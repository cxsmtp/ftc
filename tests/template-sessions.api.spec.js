// @ts-check
//
// TEMPLATES AND CLONES THAT KEEP SESSIONS AND EACH SESSION'S QUESTIONS (owner
// decision, 10 Dec 2026).
//
// A template stores its sessions as `event_templates.sessions`: each session's
// name, start (minutes after the event's start; the first is 0), length, and the
// template questions asked ONLY in chosen sessions. Save as template takes an
// event's sessions as PLANNED; a spawn creates them at the new start, the first
// with the event, and puts each question's session choice on the new event's own
// copy. A clone does the same from its source event. Anything that cannot be
// carried is skipped and named (a session under a minute, a question whose every
// chosen session was left out).
//
// Every fixture owns its events, questions and templates; every assertion is by
// value, beside a control that the rule it rules out really runs.
const { test, expect } = require("./isolated-test");
const { H, uniq, MIN, sa, rawAll, rawRun } = require("./late-entry-fixture");
const { addQuestion, sessionEvent, setSessions, rawGet } = require("./session-sets-fixture");

const DAY = 24 * 60 * MIN;
const onTheMinute = (ms) => { const d = new Date(ms); d.setUTCSeconds(0, 0); return d; };

/** A published bank question (no event). */
async function bankQuestion(api, csrf, title) {
  const r = await api.post("/api/admin/tasks", { headers: H(csrf), data: { title, description: "<p>q</p>", difficulty: "easy", answer_type: "text", correct_answer: "win", status: "published" } });
  expect(r.ok(), `create question: ${await r.text()}`).toBeTruthy();
  return (await r.json()).id;
}

/** The bank question an event's copy came from. */
const originOf = (copyId) => rawGet("SELECT copied_from_task_id o FROM tasks WHERE id=?", [copyId]).o;

/** A new event's sessions, by start; and each question's chosen sessions as indices into that list, keyed by its origin's title prefix. */
function sessionsOf(compId) {
  const slots = rawAll("SELECT id, name, start_time, duration_minutes FROM competition_timeslots WHERE competition_id=? ORDER BY start_time, name", [compId]);
  const chosen = {};
  for (const row of rawAll("SELECT task_id, timeslot_id FROM competition_task_sessions WHERE competition_id=?", [compId])) {
    const key = rawGet("SELECT title FROM tasks WHERE id=?", [row.task_id]).title.split(" ")[0];
    (chosen[key] = chosen[key] || []).push(slots.findIndex(s => s.id === row.timeslot_id));
  }
  for (const k of Object.keys(chosen)) chosen[k].sort();
  return { slots, chosen };
}

/** A three-session event: one question in every session, one in B only, one in A and C. */
async function threeSessionEvent(api, csrf) {
  const ev = await sessionEvent(api, csrf, { sessions: 3 });
  const [A, B, C] = ev.slots;
  const qAll = await addQuestion(api, csrf, ev.comp.id, { title: `all ${uniq()}` });
  const qB = await addQuestion(api, csrf, ev.comp.id, { title: `onlyB ${uniq()}` });
  const qAC = await addQuestion(api, csrf, ev.comp.id, { title: `AandC ${uniq()}` });
  expect((await setSessions(api, csrf, ev.comp.id, qB, [B.id])).ok()).toBeTruthy();
  expect((await setSessions(api, csrf, ev.comp.id, qAC, [A.id, C.id])).ok()).toBeTruthy();
  return { ...ev, qAll, qB, qAC };
}

test.describe("Save as template keeps the sessions and each session's questions; a spawn creates them", () => {
  test("a 3-session event saved as a template, then spawned: sessions at the new start spaced as planned, each choice on the new event's own copy", async () => {
    const { api, csrf } = await sa();
    try {
      const ev = await threeSessionEvent(api, csrf);
      const [A, B, C] = ev.slots;
      const name = `TS tpl ${uniq()}`;
      const r = await api.post(`/api/admin/competitions/${ev.comp.id}/save-as-template`, { headers: H(csrf), data: { name } });
      expect(r.status(), await r.text()).toBe(200);
      const saved = await r.json();
      expect(saved.sessions_kept, "every session kept").toBe(3);
      expect(saved.skipped_sessions).toEqual([]);
      expect(saved.forced_settings, "nothing left behind").toEqual([]);
      // The stored sessions: offsets from the first session (the fixture spaces
      // them a minute apart), each 240 minutes, each question by its BANK id.
      const tpl = saved.template;
      expect(tpl.sessions.map(s => [s.name, s.offset_minutes, s.duration_minutes]))
        .toEqual([[A.name, 0, 240], [B.name, 1, 240], [C.name, 2, 240]]);
      const bB = originOf(ev.qB), bAC = originOf(ev.qAC), bAll = originOf(ev.qAll);
      expect(new Set([bB, bAC, bAll]).size, "PRECONDITION: three bank origins").toBe(3);
      expect(tpl.sessions.map(s => s.task_ids.slice().sort()), "B's question in the second, A+C's in the first and third; the shared one in none (every session)")
        .toEqual([[bAC], [bB], [bAC]]);
      expect(tpl.session_count).toBe(3);
      // Recorded: the template's creation names its session count.
      const audit = rawGet("SELECT details FROM orphan_events WHERE scope_id=? AND event_type='created' ORDER BY rowid DESC LIMIT 1", [tpl.id]);
      expect(JSON.parse(audit.details).session_count, "the creation record names the sessions kept").toBe(3);

      // Spawn at a chosen start.
      const start = onTheMinute(Date.now() + 3 * DAY);
      const sp = await api.post(`/api/admin/event-templates/${tpl.id}/spawn`, { headers: H(csrf), data: { name: `TS ev ${uniq()}`, start_time: start.toISOString() } });
      expect(sp.status(), await sp.text()).toBe(200);
      const out = await sp.json();
      expect(out.sessions_copied).toBe(3);
      expect(out.task_sessions_widened).toEqual([]);
      const { slots, chosen } = sessionsOf(out.competition.id);
      expect(slots.map(s => [s.name, Date.parse(s.start_time) - start.getTime(), s.duration_minutes]), "the first session opens with the event, the others spaced as planned")
        .toEqual([[A.name, 0, 240], [B.name, MIN, 240], [C.name, 2 * MIN, 240]]);
      expect(chosen, "each choice on the new event's own copy, in the matching session").toEqual({ onlyB: [1], AandC: [0, 2] });
      // The narrowed rows name the NEW event's copies, never the bank questions.
      const narrowedIds = rawAll("SELECT DISTINCT task_id FROM competition_task_sessions WHERE competition_id=?", [out.competition.id]).map(x => x.task_id);
      for (const id of narrowedIds) {
        expect(rawGet("SELECT owner_competition_id o FROM tasks WHERE id=?", [id]).o, "a copy the new event owns").toBe(out.competition.id);
      }
      const carried = rawGet("SELECT details FROM competition_events WHERE competition_id=? AND event_type='task_sessions_carried'", [out.competition.id]);
      expect(JSON.parse(carried.details), "recorded on the new event's History, naming the template").toMatchObject({ template_id: tpl.id, questions: 2, via: "template" });
      const spawned = rawGet("SELECT details FROM orphan_events WHERE scope_id=? AND event_type='spawned' ORDER BY rowid DESC LIMIT 1", [tpl.id]);
      expect(JSON.parse(spawned.details).sessions_copied, "the template's spawn record names the sessions copied").toBe(3);
    } finally { await api.dispose(); }
  });

  test("a session under a minute is left out and named; a question asked only there is asked in every session and named; the earliest copied session opens with the event", async () => {
    const { api, csrf } = await sa();
    try {
      const ev = await threeSessionEvent(api, csrf);
      const [A, B, C] = ev.slots;
      // A question asked only in A, and A cut to no length (its plan unknown).
      const qA = await addQuestion(api, csrf, ev.comp.id, { title: `onlyA ${uniq()}` });
      expect((await setSessions(api, csrf, ev.comp.id, qA, [A.id])).ok()).toBeTruthy();
      rawRun("UPDATE competition_timeslots SET duration_minutes=0 WHERE id=?", [A.id]);
      const r = await api.post(`/api/admin/competitions/${ev.comp.id}/save-as-template`, { headers: H(csrf), data: { name: `TS cut ${uniq()}` } });
      expect(r.status(), await r.text()).toBe(200);
      const saved = await r.json();
      expect(saved.skipped_sessions, "the session with no length is named").toEqual([{ name: A.name, reason: "ended_before_start" }]);
      expect(saved.forced_settings, "a question whose only session was left out is named").toEqual(["task_sessions"]);
      expect(saved.task_sessions_widened.map(w => w.task_id), "…by its bank id").toEqual([originOf(qA)]);
      // B is now the first: it starts with the event (offset 0), C a minute later.
      expect(saved.template.sessions.map(s => [s.name, s.offset_minutes]), "offsets from the first session kept").toEqual([[B.name, 0], [C.name, 1]]);

      // The clone, from the same source: the same rules.
      const cr = await api.post(`/api/admin/competitions/${ev.comp.id}/clone`, { headers: H(csrf), data: { name: `TS clone ${uniq()}` } });
      expect(cr.status(), await cr.text()).toBe(200);
      const c = await cr.json();
      expect(c.skipped_sessions).toEqual([{ name: A.name, reason: "ended_before_start" }]);
      expect(c.forced_settings, "the clone names the question that lost its session").toContain("task_sessions");
      expect(c.task_sessions_widened.map(w => w.title.split(" ")[0])).toEqual(["onlyA"]);
      const { slots, chosen } = sessionsOf(c.competition.id);
      expect(Date.parse(slots[0].start_time), "the first COPIED session opens with the copy").toBe(Date.parse(c.competition.start_time));
      expect(slots.map(s => s.name)).toEqual([B.name, C.name]);
      // onlyA is in every session now (no row); A+C keeps C; onlyB keeps B.
      expect(chosen).toEqual({ onlyB: [0], AandC: [1] });
      const carried = JSON.parse(rawGet("SELECT details FROM competition_events WHERE competition_id=? AND event_type='task_sessions_carried'", [c.competition.id]).details);
      expect(carried.cloned_from, "recorded, naming the source").toBe(ev.comp.id);
      expect(carried.widened.length, "…and the question that lost its session").toBe(1);
    } finally { await api.dispose(); }
  });
});

test.describe("Save as template: a single session left is not kept", () => {
  test("two sessions, one cut to no length: neither is kept, each named (a template holds two or more or none); the spawn makes a one-sitting event", async () => {
    const { api, csrf } = await sa();
    try {
      const ev = await sessionEvent(api, csrf, { sessions: 2 });
      const [A, B] = ev.slots;
      await addQuestion(api, csrf, ev.comp.id, { title: `one ${uniq()}` });
      rawRun("UPDATE competition_timeslots SET duration_minutes=0 WHERE id=?", [A.id]);
      const r = await api.post(`/api/admin/competitions/${ev.comp.id}/save-as-template`, { headers: H(csrf), data: { name: `TS one ${uniq()}` } });
      expect(r.status(), await r.text()).toBe(200);
      const saved = await r.json();
      expect(saved.skipped_sessions).toEqual([{ name: A.name, reason: "ended_before_start" }, { name: B.name, reason: "only_one" }]);
      expect(saved.template.sessions).toEqual([]);
      expect(saved.sessions_kept).toBe(0);
      const sp = await api.post(`/api/admin/event-templates/${saved.template.id}/spawn`, { headers: H(csrf), data: { name: `TS one ev ${uniq()}` } });
      expect(sp.status(), await sp.text()).toBe(200);
      expect((await sp.json()).sessions_copied).toBe(0);
    } finally { await api.dispose(); }
  });
});

test.describe("Template sessions: what a create and an edit accept", () => {
  test("a Competition template's sessions are validated, normalised and refused by name", async () => {
    const { api, csrf } = await sa();
    try {
      const q1 = await bankQuestion(api, csrf, `TSv one ${uniq()}`);
      const q2 = await bankQuestion(api, csrf, `TSv two ${uniq()}`);
      const base = (sessions, extra = {}) => ({ name: `TSv ${uniq()}`, event_kind: "tournament", settings: { duration_minutes: 300 }, task_ids: [q1, q2], sessions, ...extra });
      const post = (data) => api.post("/api/admin/event-templates", { headers: H(csrf), data });
      const refused = async (data, code, status = 400) => {
        const r = await post(data);
        expect(r.status(), `${code}: ${await r.text()}`).toBe(status);
        const b = await r.json();
        expect(b.code).toBe(code);
        expect(rawGet("SELECT COUNT(*) n FROM event_templates WHERE name=?", [data.name]).n, `${code}: nothing saved`).toBe(0);
        return b;
      };
      const two = [{ name: "Morning", offset_minutes: 0, duration_minutes: 60 }, { name: "Evening", offset_minutes: 480, duration_minutes: 60 }];
      // A kind with no sessions holds none.
      await refused(base(two, { event_kind: "booth", settings: { duration_minutes: 60 }, task_ids: [] }), "template_sessions_forbidden");
      await refused(base(two, { event_kind: "program", settings: { duration_minutes: 43200 }, task_ids: [] }), "template_sessions_forbidden");
      // The first session starts with the event.
      await refused(base([{ name: "Late", offset_minutes: 5, duration_minutes: 60 }, { name: "Later", offset_minutes: 65, duration_minutes: 60 }]), "template_sessions_first_offset");
      // Two sessions with one name (case-insensitive).
      await refused(base([{ name: "Same", offset_minutes: 0, duration_minutes: 60 }, { name: "same", offset_minutes: 60, duration_minutes: 60 }]), "template_session_name_taken");
      // A question the template does not hold.
      const other = await bankQuestion(api, csrf, `TSv other ${uniq()}`);
      const stray = await refused(base([{ ...two[0], task_ids: [other] }, two[1]]), "template_session_task_unknown");
      expect(stray.task_id, "it names the question").toBe(other);
      // Two or more sessions, or none (the event form's multi-session rule).
      await refused(base([two[0]]), "template_sessions_need_two");
      // Shapes: an unknown key, a length of 0, a fractional start, too many.
      const bad1 = await refused(base([{ ...two[0], room: "1" }, two[1]]), "template_sessions_invalid");
      expect(bad1.field).toBe("sessions[0].room");
      await refused(base([{ ...two[0], duration_minutes: 0 }, two[1]]), "template_sessions_invalid");
      await refused(base([two[0], { ...two[1], offset_minutes: 1.5 }]), "template_sessions_invalid");
      await refused(base(Array.from({ length: 21 }, (_, i) => ({ name: `S${i}`, offset_minutes: i * 10, duration_minutes: 10 }))), "template_sessions_invalid");
      await refused(base("two"), "template_sessions_invalid");
      // CONTROL: twenty is the cap, accepted.
      const twenty = await post(base(Array.from({ length: 20 }, (_, i) => ({ name: `S${i}`, offset_minutes: i * 10, duration_minutes: 10 }))));
      expect(twenty.status(), await twenty.text()).toBe(200);

      // Accepted: names trimmed, a question every session names stored as none.
      const okName = `TSv ok ${uniq()}`;
      const ok = await post(base([{ name: "  Morning  ", offset_minutes: 0, duration_minutes: 60, task_ids: [q1, q2] }, { ...two[1], task_ids: [q1] }], { name: okName }));
      expect(ok.status(), await ok.text()).toBe(200);
      const t = (await ok.json()).template;
      expect(t.sessions, "trimmed; q1 (named by both) is in every session, q2 in the first only").toEqual([
        { name: "Morning", offset_minutes: 0, duration_minutes: 60, task_ids: [q2] },
        { name: "Evening", offset_minutes: 480, duration_minutes: 60, task_ids: [] },
      ]);

      // EDIT. Removing q2 from the list without sending sessions drops it from them.
      const put = (data) => api.put(`/api/admin/event-templates/${t.id}`, { headers: H(csrf), data });
      const p1 = await put({ task_ids: [q1] });
      expect(p1.status(), await p1.text()).toBe(200);
      expect((await p1.json()).template.sessions.map(s => s.task_ids), "q2 left its session with the list").toEqual([[], []]);
      // A kind change to one without sessions, sessions not sent: refused.
      const p2 = await put({ event_kind: "booth", settings: { duration_minutes: 60 } });
      expect(p2.status(), await p2.text()).toBe(400);
      expect((await p2.json()).code).toBe("template_sessions_forbidden");
      expect(rawGet("SELECT event_kind k FROM event_templates WHERE id=?", [t.id]).k, "unchanged").toBe("tournament");
      // CONTROL: the same change with the sessions removed is saved.
      const p3 = await put({ event_kind: "booth", settings: { duration_minutes: 60 }, sessions: [] });
      expect(p3.status(), await p3.text()).toBe(200);
      expect((await p3.json()).template.sessions).toEqual([]);
      expect(JSON.parse(rawGet("SELECT sessions s FROM event_templates WHERE id=?", [t.id]).s)).toEqual([]);
    } finally { await api.dispose(); }
  });

  test("Reset to default clears a built-in's sessions", async () => {
    const { api, csrf } = await sa();
    try {
      const list = (await (await api.get("/api/admin/event-templates")).json()).templates;
      const b = list.find(x => x.is_builtin && x.event_kind === "tournament");
      expect(b, "PRECONDITION: a Competition built-in").toBeTruthy();
      const p = await api.put(`/api/admin/event-templates/${b.id}`, { headers: H(csrf), data: { sessions: [{ name: "One", offset_minutes: 0, duration_minutes: 30 }, { name: "Two", offset_minutes: 30, duration_minutes: 30 }] } });
      expect(p.status(), await p.text()).toBe(200);
      expect((await p.json()).template.session_count, "PRECONDITION: an edit gave it sessions").toBe(2);
      try {
        const r = await api.post(`/api/admin/event-templates/${b.id}/reset`, { headers: H(csrf) });
        expect(r.status(), await r.text()).toBe(200);
        expect((await r.json()).template.sessions, "the shipped definition has none").toEqual([]);
      } finally {
        await api.post(`/api/admin/event-templates/${b.id}/reset`, { headers: H(csrf) });
      }
    } finally { await api.dispose(); }
  });

  test("a spawn re-judges the stored sessions: one an older release left invalid is refused (409 template_invalid) and makes no event", async () => {
    const { api, csrf } = await sa();
    try {
      const r = await api.post("/api/admin/event-templates", { headers: H(csrf), data: { name: `TSj ${uniq()}`, event_kind: "tournament", settings: { duration_minutes: 120 }, sessions: [{ name: "A", offset_minutes: 0, duration_minutes: 60 }, { name: "B", offset_minutes: 60, duration_minutes: 60 }] } });
      expect(r.status(), await r.text()).toBe(200);
      const tpl = (await r.json()).template;
      const good = rawGet("SELECT sessions s FROM event_templates WHERE id=?", [tpl.id]).s;
      rawRun("UPDATE event_templates SET sessions=? WHERE id=?", [JSON.stringify([{ name: "A", offset_minutes: 10, duration_minutes: 60, task_ids: [] }]), tpl.id]);
      const name = `TSj ev ${uniq()}`;
      const sp = await api.post(`/api/admin/event-templates/${tpl.id}/spawn`, { headers: H(csrf), data: { name } });
      expect(sp.status(), await sp.text()).toBe(409);
      expect((await sp.json()).code).toBe("template_invalid");
      expect(rawGet("SELECT COUNT(*) n FROM competitions WHERE name=?", [name]).n).toBe(0);
      rawRun("UPDATE event_templates SET sessions=? WHERE id=?", [good, tpl.id]);
      const ok = await api.post(`/api/admin/event-templates/${tpl.id}/spawn`, { headers: H(csrf), data: { name } });
      expect(ok.status(), `CONTROL: valid again, it spawns: ${await ok.text()}`).toBe(200);
      expect((await ok.json()).sessions_copied).toBe(2);
    } finally { await api.dispose(); }
  });
});

test.describe("Template sessions and what the reader may view", () => {
  test("an event admin reading a template sees no session naming a question they cannot view; their spawn leaves it out uncounted and keeps the sessions", async () => {
    // Built inside the test: buildWorld signs the superadmin in again.
    const { buildWorld, assignTask } = require("./event-admin-helpers");
    const w = await buildWorld();
    try {
      const seen = await bankQuestion(w.sa, w.saCsrf, `seen ${uniq()}`);
      const hidden = await bankQuestion(w.sa, w.saCsrf, `hidden ${uniq()}`);
      // "Used by an event I run": the event admin may view `seen`, never `hidden`.
      await assignTask(w.sa, w.saCsrf, seen, [w.mine.id]);
      const r = await w.sa.post("/api/admin/event-templates", { headers: H(w.saCsrf), data: {
        name: `TSvis ${uniq()}`, event_kind: "tournament", settings: { duration_minutes: 120 }, task_ids: [seen, hidden],
        sessions: [{ name: "A", offset_minutes: 0, duration_minutes: 60, task_ids: [seen, hidden] }, { name: "B", offset_minutes: 60, duration_minutes: 60, task_ids: [] }],
      } });
      expect(r.status(), await r.text()).toBe(200);
      const id = (await r.json()).template.id;
      const sat = (await (await w.sa.get(`/api/admin/event-templates/${id}`)).json()).template;
      expect(sat.sessions[0].task_ids.slice().sort(), "CONTROL: the superadmin reads both").toEqual([seen, hidden].sort());
      const eat = (await (await w.eaApi.get(`/api/admin/event-templates/${id}`)).json()).template;
      expect(eat.withheld_task_count, "PRECONDITION: the event admin may not view one").toBe(1);
      expect(eat.sessions[0].task_ids, "the hidden question is withheld from the session too").toEqual([seen]);
      expect(JSON.stringify(eat).includes(hidden), "its id appears nowhere in the answer").toBe(false);

      const sp = await w.eaApi.post(`/api/admin/event-templates/${id}/spawn`, { headers: H(w.eaCsrf), data: { name: `TSvis ev ${uniq()}` } });
      expect(sp.status(), await sp.text()).toBe(200);
      const out = await sp.json();
      expect(out.skipped_challenges).toEqual([{ reason: "not_visible" }]);
      expect(out.sessions_copied).toBe(2);
      expect(out.task_sessions_widened, "a question left out is not a widened one").toEqual([]);
      expect(sessionsOf(out.competition.id).chosen, "the seen question is asked in A only").toEqual({ seen: [0] });
    } finally {
      for (const a of [w.sa, w.eaApi, w.zeroApi]) { try { await a.dispose(); } catch (_) { /* best effort */ } }
    }
  });
});
