"use strict";

// GET HELP — support cases and enhancement requests (routes/support.js,
// lib/support.js). Pinned here, by value:
//
//   1. Raising: a case is numbered SUP-NNNN with priority Normal unless chosen,
//      an enhancement ENH-NNNN with none (a priority sent with one is refused);
//      every bad kind, title and message is refused by name; the audit row is
//      an ORPHANED `support` event naming the kind and priority, never the
//      title or the message (searched for by value).
//   2. Privacy: another person's request answers exactly what a request that
//      does not exist answers, for the read and the reply, and is in nobody
//      else's list.
//   3. The conversation: the team answers (status kept), moves it to Waiting;
//      the requester's reply moves Waiting → In progress and Completed → New;
//      each change is in the history.
//   4. Email (`support_request`): a new request reaches the requester and the
//      team; the team's reply and a status change reach the requester only; the
//      requester's reply reaches the team only. No mail subject holds the
//      request's title (a subject is kept on the recipient's History).
//   5. Who: a participant and an event admin are refused the queue; a custom
//      role holding support.manage reads it (CONTROL: one without it is
//      refused); a role scoped to its events cannot be given it; a session
//      viewing as someone is refused even the reads; the built-in superadmin
//      answers but raises nothing (403, never a 401).
//   6. Limits: the 21st request within an hour is refused (429) and allowed
//      once those requests are over an hour old; a request with 500 messages
//      takes no more.
//   7. Email mode (Settings → Get help): raising is refused with the address;
//      an admin without settings.edit cannot change it; a bad channel is
//      refused.
//   8. Erasure: deleting the requester deletes their requests and messages;
//      deleting a team member leaves their answer as "A former team member".

const { test, expect } = require("./isolated-test");
const { BASE, TEST_DB_PATH, apiLogin } = require("./helpers");
const { H, uniq, makeParticipant } = require("./event-admin-helpers");

test.use({ baseURL: BASE });

const T = uniq("sup").replace(/[^a-zA-Z0-9]/g, "").slice(-12);

function db(fn, { readonly = true } = {}) {
  const Database = require("better-sqlite3");
  const d = new Database(TEST_DB_PATH, readonly ? { readonly: true } : {});
  if (!readonly) d.pragma("busy_timeout = 5000");
  try { return fn(d); } finally { d.close(); }
}
const write = (fn) => db(fn, { readonly: false });

async function call(api, csrf, method, url, data) {
  const r = await api.fetch(url, { method, headers: H(csrf), ...(data === undefined ? {} : { data }) });
  let body = null;
  try { body = await r.json(); } catch (_) { body = null; }
  return { status: r.status(), body };
}

let sa, saCsrf;
test.beforeAll(async () => {
  const s = await apiLogin("superadmin");
  sa = s.api; saCsrf = s.csrf;
});

async function person(label, role) {
  const p = await makeParticipant(sa, saCsrf, `${label}${T}`);
  if (role) {
    const r = await call(sa, saCsrf, "PATCH", `/api/admin/users/${p.id}/role`, { role });
    expect(r.status, `role ${label}: ${JSON.stringify(r.body)}`).toBe(200);
  }
  const l = await apiLogin(p.email);
  return { ...p, api: l.api, csrf: l.csrf };
}

async function raise(p, body) {
  return call(p.api, p.csrf, "POST", "/api/support", body);
}

/** Every `email_sent` row with reason support_request, for these users, after `since`, about request `id`. */
function supportMails(userIds, since, id) {
  return db(d => d.prepare(`SELECT user_id, details, changed_at FROM user_events WHERE event_type='email_sent'
      AND user_id IN (SELECT value FROM json_each(?)) AND changed_at>=? ORDER BY changed_at, rowid`).all(JSON.stringify(userIds), since))
    .map(r => ({ user_id: r.user_id, ...JSON.parse(r.details || "{}") }))
    .filter(r => r.reason === "support_request" && String(r.subject || "").includes(`${id}:`));
}

async function mailsSettle(userIds, since, id, expected) {
  await expect.poll(() => supportMails(userIds, since, id).length, { timeout: 15000 }).toBeGreaterThanOrEqual(expected);
  // A moment more, so a mail that should NOT have gone would have been recorded.
  await new Promise(r => setTimeout(r, 400));
  return supportMails(userIds, since, id);
}

test.describe("Get help — support cases and enhancements", () => {
  let alice, bob, admin;
  test.beforeAll(async () => {
    alice = await person("alice");
    bob = await person("bob");
    admin = await person("helper", "admin");
  });

  test("raising: numbers, priority, refusals, and an audit row without the words", async () => {
    const title = `Cannot open challenge ${T}`;
    const text = `The page stays blank ${T}\nsecond line`;
    const c = await raise(alice, { kind: "case", subject: title, text });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    expect(c.body.request.id).toMatch(/^SUP-\d{4,}$/);
    expect(c.body.request).toMatchObject({ kind: "case", subject: title, priority: "normal", status: "new", mine: true });
    expect(c.body.request.conversation.map(m => [m.text, m.team, m.mine])).toEqual([[text, false, true]]);

    const e = await raise(alice, { kind: "enhancement", subject: `Dark mode for certificates ${T}`, text: "Please." });
    expect(e.status, JSON.stringify(e.body)).toBe(201);
    expect(e.body.request.id).toMatch(/^ENH-\d{4,}$/);
    expect(e.body.request.priority).toBe(null);

    const u = await raise(alice, { kind: "case", subject: `Urgent ${T}`, text: "x", priority: "urgent" });
    expect(u.body.request.priority).toBe("urgent");
    // The next case takes the next number.
    const n = (id) => parseInt(id.split("-")[1], 10);
    expect(n(u.body.request.id)).toBe(n(c.body.request.id) + 1);

    for (const [body, code] of [
      [{ kind: "bug", subject: "a", text: "b" }, "support_kind_invalid"],
      [{ kind: "enhancement", subject: "a", text: "b", priority: "high" }, "support_priority_not_accepted"],
      [{ kind: "case", subject: "a", text: "b", priority: "whenever" }, "support_priority_invalid"],
      [{ kind: "case", subject: "   ", text: "b" }, "support_subject_required"],
      [{ kind: "case", subject: 42, text: "b" }, "support_subject_required"],
      [{ kind: "case", subject: "x".repeat(201), text: "b" }, "support_subject_too_long"],
      [{ kind: "case", subject: "two\nlines", text: "b" }, "support_subject_invalid"],
      [{ kind: "case", subject: "a", text: "  " }, "support_message_required"],
      [{ kind: "case", subject: "a", text: ["b"] }, "support_message_required"],
      [{ kind: "case", subject: "a", text: "x".repeat(10001) }, "support_message_too_long"],
      [{ kind: "case", subject: "a", text: "bell\u0007" }, "support_message_invalid"],
    ]) {
      const r = await raise(alice, body);
      expect([r.status, r.body && r.body.code], JSON.stringify(body).slice(0, 80)).toEqual([400, code]);
    }

    const rows = db(d => d.prepare("SELECT event_type, scope_id, changed_by, details FROM orphan_events WHERE scope='support' AND scope_id=?").all(c.body.request.id));
    expect(rows.map(r => r.event_type)).toEqual(["support_request_created"]);
    const det = JSON.parse(rows[0].details);
    expect(det).toMatchObject({ kind: "case", priority: "normal" });
    expect(det.ip, "the request context").toBeTruthy();
    expect(rows[0].changed_by).toBe(alice.email);
    expect(rows[0].details, "never the title").not.toContain(T);
  });

  test("privacy: another person's request reads as one that does not exist", async () => {
    const c = await raise(alice, { kind: "case", subject: `Private ${T}`, text: "mine" });
    const id = c.body.request.id;
    const theirs = await call(bob.api, bob.csrf, "GET", `/api/support/${id}`);
    const none = await call(bob.api, bob.csrf, "GET", "/api/support/SUP-999999");
    const junk = await call(bob.api, bob.csrf, "GET", "/api/support/not-an-id");
    expect(theirs.status).toBe(404);
    expect(theirs.body).toEqual(none.body);
    expect(junk.body).toEqual(none.body);
    const reply = await call(bob.api, bob.csrf, "POST", `/api/support/${id}/messages`, { text: "hello" });
    expect([reply.status, reply.body]).toEqual([404, none.body]);
    const list = await call(bob.api, bob.csrf, "GET", "/api/support");
    expect(list.status).toBe(200);
    expect(list.body.requests.map(r => r.id)).not.toContain(id);
    const own = await call(alice.api, alice.csrf, "GET", "/api/support");
    expect(own.body.requests.map(r => r.id), "CONTROL: the owner lists it").toContain(id);
    expect(own.body.channel).toEqual({ mode: "portal", email: "" });
  });

  test("the conversation, the status rules, and who is emailed", async () => {
    const since = new Date(Date.now() - 1000).toISOString();
    const title = `Score looks wrong ${T}`;
    const c = await raise(alice, { kind: "case", subject: title, text: "My score dropped." });
    const id = c.body.request.id;
    let mails = await mailsSettle([alice.id, admin.id, bob.id], since, id, 2);
    expect(mails.filter(m => m.user_id === alice.id).length, "the requester's acknowledgement").toBe(1);
    expect(mails.filter(m => m.user_id === admin.id).length, "the team hears of it").toBe(1);
    expect(mails.filter(m => m.user_id === bob.id).length, "nobody else").toBe(0);

    // The queue lists it with who raised it.
    const q = await call(admin.api, admin.csrf, "GET", "/api/admin/support");
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    const row = q.body.requests.find(r => r.id === id);
    expect(row).toMatchObject({ subject: title, status: "new", message_count: 1, requester_name: expect.stringContaining("Event") });

    let t = Date.now();
    let s = new Date(t - 50).toISOString();
    const ans = await call(admin.api, admin.csrf, "POST", `/api/admin/support/${id}/messages`, { text: "Looking into it." });
    expect(ans.status, JSON.stringify(ans.body)).toBe(200);
    expect(ans.body.request.status, "an answer keeps the status").toBe("new");
    mails = await mailsSettle([alice.id, admin.id], s, id, 1);
    expect(mails.map(m => m.user_id), "the team's answer reaches the requester only").toEqual([alice.id]);

    s = new Date(Date.now() - 50).toISOString();
    const w = await call(admin.api, admin.csrf, "POST", `/api/admin/support/${id}/status`, { status: "waiting" });
    expect([w.status, w.body.changed, w.body.request.status]).toEqual([200, true, "waiting"]);
    mails = await mailsSettle([alice.id, admin.id], s, id, 1);
    expect(mails.map(m => m.user_id), "a status change reaches the requester only").toEqual([alice.id]);
    const same = await call(admin.api, admin.csrf, "POST", `/api/admin/support/${id}/status`, { status: "waiting" });
    expect(same.body.changed, "an unchanged status is no change").toBe(false);
    const bad = await call(admin.api, admin.csrf, "POST", `/api/admin/support/${id}/status`, { status: "closed" });
    expect([bad.status, bad.body.code]).toEqual([400, "support_status_invalid"]);

    s = new Date(Date.now() - 50).toISOString();
    const rep = await call(alice.api, alice.csrf, "POST", `/api/support/${id}/messages`, { text: "Thanks!" });
    expect(rep.body.request.status, "a reply while waiting → in progress").toBe("in_progress");
    mails = await mailsSettle([alice.id, admin.id], s, id, 1);
    expect(mails.map(m => m.user_id), "the requester's reply reaches the team only").toEqual([admin.id]);

    await call(admin.api, admin.csrf, "POST", `/api/admin/support/${id}/status`, { status: "completed" });
    const reopen = await call(alice.api, alice.csrf, "POST", `/api/support/${id}/messages`, { text: "It happened again." });
    expect(reopen.body.request.status, "a reply to a completed request reopens it").toBe("new");
    expect(reopen.body.request.history.map(h => h.status)).toEqual(["new", "waiting", "in_progress", "completed", "new"]);
    const conv = reopen.body.request.conversation;
    expect(conv.map(m => [m.team, m.mine])).toEqual([[false, true], [true, false], [false, true], [false, true]]);
    expect(conv[1].name).toContain("Event");

    const all = supportMails([alice.id, admin.id], since, id);
    expect(all.length).toBeGreaterThanOrEqual(6);
    for (const m of all) {
      expect(m.subject).toContain(id);
      expect(m.subject, "a mail subject never holds the title").not.toContain(T);
      expect(m.competition_id, "names no event").toBe(null);
    }
    const audit = db(d => d.prepare("SELECT event_type, details FROM orphan_events WHERE scope='support' AND scope_id=? ORDER BY changed_at, rowid").all(id));
    expect(audit.map(a => a.event_type)).toEqual(["support_request_created", "support_message_added", "support_status_changed",
      "support_message_added", "support_status_changed", "support_message_added"]);
    for (const a of audit) expect(a.details, "no words in the audit").not.toMatch(/Looking into it|Thanks|again|dropped/);
  });

  test("a team member's own request: their answer is the requester's, and nothing mails them about their own act", async () => {
    const since = new Date(Date.now() - 1000).toISOString();
    const c = await raise(admin, { kind: "case", subject: `My own ${T}`, text: "Mine." });
    expect(c.status, JSON.stringify(c.body)).toBe(201);
    const id = c.body.request.id;
    await mailsSettle([admin.id], since, id, 1);   // the acknowledgement of a new request
    const s1 = new Date(Date.now() - 50).toISOString();
    const w = await call(admin.api, admin.csrf, "POST", `/api/admin/support/${id}/status`, { status: "waiting" });
    expect(w.body.changed).toBe(true);
    const ans = await call(admin.api, admin.csrf, "POST", `/api/admin/support/${id}/messages`, { text: "Adding to my own." });
    expect(ans.status, JSON.stringify(ans.body)).toBe(200);
    expect(ans.body.request.conversation.at(-1), "written as its requester").toMatchObject({ team: false, mine: true });
    expect(ans.body.request.status, "and it moves the status as a requester's reply does").toBe("in_progress");
    await new Promise(r => setTimeout(r, 800));
    expect(supportMails([admin.id], s1, id).length, "no mail to the person who acted").toBe(0);
  });

  test("who may: the queue, custom roles, impersonation and the built-in account", async () => {
    const c = await raise(alice, { kind: "case", subject: `Who ${T}`, text: "x" });
    const id = c.body.request.id;
    expect((await call(alice.api, alice.csrf, "GET", "/api/admin/support")).status, "a participant").toBe(403);
    const ea = await person("organiser", "event_admin");
    const e = await call(ea.api, ea.csrf, "GET", "/api/admin/support");
    expect([e.status, e.body.code]).toEqual([403, "event_admin_forbidden"]);

    const mkRole = async (label, scope_mode, permissions) => call(sa, saCsrf, "POST", "/api/admin/roles", { label: `${label} ${T}`, scope_mode, permissions });
    const helpdesk = await mkRole("Helpdesk", "all", ["panel.access", "support.manage"]);
    expect(helpdesk.status, JSON.stringify(helpdesk.body)).toBe(200);
    const other = await mkRole("Viewer", "all", ["panel.access", "events.view"]);
    const scoped = await mkRole("Scoped helpdesk", "granted", ["panel.access", "support.manage"]);
    expect([scoped.status, scoped.body.code], "platform-wide: never a scoped role's").toEqual([400, "role_permission_needs_every_event"]);
    const hd = await person("desk", helpdesk.body.role.id);
    const ot = await person("viewer", other.body.role.id);
    const ok = await call(hd.api, hd.csrf, "GET", `/api/admin/support/${id}`);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.request.requester.id).toBe(alice.id);
    expect(ok.body.request.requester.name).toContain("Event");
    expect(JSON.stringify(ok.body), "the address only to a role that may see people").not.toContain(alice.email);
    const withPeople = await call(admin.api, admin.csrf, "GET", `/api/admin/support/${id}`);
    expect(withPeople.body.request.requester.email, "CONTROL: an admin (participants.view) sees it").toBe(alice.email);
    const no = await call(ot.api, ot.csrf, "GET", `/api/admin/support/${id}`);
    expect([no.status, no.body.code, no.body.permission], "CONTROL: a role without it").toEqual([403, "permission_denied", "support.manage"]);

    // The built-in superadmin answers, and raises nothing (403, never a 401).
    const b = await call(sa, saCsrf, "POST", `/api/admin/support/${id}/messages`, { text: "From the built-in account." });
    expect(b.status, JSON.stringify(b.body)).toBe(200);
    expect(b.body.request.conversation.at(-1)).toMatchObject({ team: true, name: "Support team" });
    const r = await call(sa, saCsrf, "POST", "/api/support", { kind: "case", subject: "x", text: "y" });
    expect([r.status, r.body.code]).toEqual([403, "support_needs_account"]);
    expect((await call(sa, saCsrf, "GET", "/api/support")).status).toBe(403);

    // Viewing as someone: not even a read.
    const view = await person("viewas");
    const im = await call(sa, saCsrf, "POST", `/api/admin/participants/${view.id}/impersonate`, {});
    expect(im.status, JSON.stringify(im.body)).toBe(200);
    const csrf2 = (await (await sa.get("/api/csrf-token")).json()).csrfToken;
    try {
      const g = await call(sa, csrf2, "GET", "/api/support");
      expect([g.status, g.body.code]).toEqual([403, "impersonation_support_refused"]);
      const p = await call(sa, csrf2, "POST", "/api/support", { kind: "case", subject: "x", text: "y" });
      expect(p.status).toBe(403);
      expect(db(d => d.prepare("SELECT COUNT(*) n FROM support_requests WHERE requester_id=?").get(view.id).n)).toBe(0);
    } finally {
      await call(sa, csrf2, "POST", "/api/impersonation/exit", {});
      saCsrf = (await (await sa.get("/api/csrf-token")).json()).csrfToken;
    }
  });

  test("limits: 20 an hour, and 500 messages a request", async () => {
    const carol = await person("carol");
    const nowIso = new Date().toISOString();
    write(d => {
      const ins = d.prepare("INSERT INTO support_requests (id, kind, subject, priority, status, requester_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)");
      for (let i = 0; i < 20; i++) ins.run(`SUP-${900000 + i}`, "case", "seed", "normal", "new", carol.id, nowIso, nowIso);
    });
    const r = await raise(carol, { kind: "case", subject: "twenty-first", text: "x" });
    expect([r.status, r.body.code]).toEqual([429, "support_too_many"]);
    write(d => d.prepare("UPDATE support_requests SET created_at=? WHERE requester_id=?").run(new Date(Date.now() - 3_700_000).toISOString(), carol.id));
    const ok = await raise(carol, { kind: "case", subject: "after the hour", text: "x" });
    expect(ok.status, "CONTROL: allowed once they are over an hour old").toBe(201);

    const id = ok.body.request.id;
    write(d => {
      const ins = d.prepare("INSERT INTO support_messages (request_id, author_id, from_team, body, created_at) VALUES (?,?,0,'m',?)");
      for (let i = 0; i < 498; i++) ins.run(id, carol.id, nowIso);
    });
    const last = await call(carol.api, carol.csrf, "POST", `/api/support/${id}/messages`, { text: "the 500th" });
    expect(last.status, JSON.stringify(last.body).slice(0, 200)).toBe(200);
    expect(last.body.request.can_reply).toBe(false);
    const full = await call(carol.api, carol.csrf, "POST", `/api/support/${id}/messages`, { text: "the 501st" });
    expect([full.status, full.body.code]).toEqual([409, "support_request_full"]);
  });

  test("email mode: raising is refused with the address; who may change it", async () => {
    try {
      const helper = admin;
      const ro = await call(helper.api, helper.csrf, "GET", "/api/admin/support-channel");
      expect(ro.status).toBe(200);
      expect(ro.body).toMatchObject({ mode: "portal", can_edit: false });
      const no = await call(helper.api, helper.csrf, "PUT", "/api/admin/support-channel", { mode: "email", email: "help@acme.com" });
      expect(no.status, "an admin without settings.edit").toBe(403);
      for (const [body, code] of [[{ mode: "fax" }, "support_channel_mode_invalid"], [{ mode: "email" }, "support_channel_email_required"],
        [{ mode: "email", email: "not an address" }, "support_channel_email_invalid"]]) {
        const r = await call(sa, saCsrf, "PUT", "/api/admin/support-channel", body);
        expect([r.status, r.body.code]).toEqual([400, code]);
      }
      const set = await call(sa, saCsrf, "PUT", "/api/admin/support-channel", { mode: "email", email: "Help@Acme.com" });
      expect(set.body).toMatchObject({ ok: true, mode: "email", email: "help@acme.com", source: "settings" });
      const r = await raise(alice, { kind: "case", subject: "by mail", text: "x" });
      expect([r.status, r.body.code, r.body.email]).toEqual([409, "support_by_email", "help@acme.com"]);
      const list = await call(alice.api, alice.csrf, "GET", "/api/support");
      expect(list.body.channel).toEqual({ mode: "email", email: "help@acme.com" });
      const ev = db(d => d.prepare("SELECT details FROM settings_events WHERE setting_key='support_channel' ORDER BY changed_at DESC, rowid DESC LIMIT 1").get());
      expect(JSON.parse(ev.details)).toMatchObject({ mode: { from: "portal", to: "email" } });
    } finally {
      const back = await call(sa, saCsrf, "PUT", "/api/admin/support-channel", { mode: "portal", email: "" });
      expect(back.body.mode).toBe("portal");
    }
  });

  test("erasure: the requester's requests go with them; a team member's answer stays, unnamed", async () => {
    const dan = await person("dan");
    const helper2 = await person("helper2", "admin");
    const c = await raise(dan, { kind: "case", subject: "erase me", text: "x" });
    const kept = await raise(alice, { kind: "case", subject: `kept ${T}`, text: "x" });
    await call(helper2.api, helper2.csrf, "POST", `/api/admin/support/${kept.body.request.id}/messages`, { text: "answer from helper2" });

    expect((await call(sa, saCsrf, "DELETE", `/api/admin/participants/${dan.id}`)).status).toBe(200);
    expect(db(d => d.prepare("SELECT COUNT(*) n FROM support_requests WHERE id=?").get(c.body.request.id).n)).toBe(0);
    expect(db(d => d.prepare("SELECT COUNT(*) n FROM support_messages WHERE request_id=?").get(c.body.request.id).n)).toBe(0);

    await call(sa, saCsrf, "PATCH", `/api/admin/users/${helper2.id}/role`, { role: "participant" });
    expect((await call(sa, saCsrf, "DELETE", `/api/admin/participants/${helper2.id}`)).status).toBe(200);
    const after = await call(alice.api, alice.csrf, "GET", `/api/support/${kept.body.request.id}`);
    expect(after.body.request.conversation.at(-1)).toMatchObject({ team: true, text: "answer from helper2", name: "A former team member" });
  });
});
