// @ts-check
//
// DELETING A SESSION MUST NOT WIDEN A QUESTION INTO A STARTED SESSION.
//
// A question chosen for some sessions holds `competition_task_sessions` rows;
// no row reads as EVERY session (lib/session-tasks.js `inSessionSql`). Deleting
// the last session a question was chosen for removed its last row (CASCADE), so
// the question silently joined every session, a started or ended one included,
// moving that session's maximum, percentages and finish after the fact. The
// single and bulk deletes now refuse 409 `session_delete_widens_questions`,
// naming the questions, while any OTHER session of the event has started; with
// none started the delete goes ahead and the question is back in every session.
const { test, expect } = require("./isolated-test");
const { H, uniq, sa, rawAll } = require("./late-entry-fixture");
const { addQuestion, sessionEvent, setSessions, goLive } = require("./session-sets-fixture");

const rowsFor = (compId, taskId) => rawAll("SELECT timeslot_id FROM competition_task_sessions WHERE competition_id=? AND task_id=?", [compId, taskId]);

test.describe("session delete and per-session question sets", () => {
  test("with no session started the delete goes ahead and the question is back in every session", async () => {
    const { api, csrf } = await sa();
    const { comp, slots } = await sessionEvent(api, csrf, { sessions: 3 });
    const [, , C] = slots;
    const q = await addQuestion(api, csrf, comp.id, { title: `onlyC ${uniq()}` });
    expect((await setSessions(api, csrf, comp.id, q, [C.id])).ok()).toBeTruthy();
    expect(rowsFor(comp.id, q).length).toBe(1);
    const r = await api.delete(`/api/admin/competitions/${comp.id}/timeslots/${C.id}`, { headers: H(csrf) });
    expect(r.status(), await r.text()).toBe(200);
    expect(rowsFor(comp.id, q)).toEqual([]);
  });

  test("once another session has started, single and bulk deletes that would leave a question unchosen are refused by name", async () => {
    const { api, csrf } = await sa();
    const { comp, slots } = await sessionEvent(api, csrf, { sessions: 3 });
    const [A, B, C] = slots;
    const q1 = await addQuestion(api, csrf, comp.id, { title: `Q1 onlyC ${uniq()}` });
    const q2 = await addQuestion(api, csrf, comp.id, { title: `Q2 BandC ${uniq()}` });
    expect((await setSessions(api, csrf, comp.id, q1, [C.id])).ok()).toBeTruthy();
    expect((await setSessions(api, csrf, comp.id, q2, [B.id, C.id])).ok()).toBeTruthy();
    await goLive(comp.id, [A.id]);

    const single = await api.delete(`/api/admin/competitions/${comp.id}/timeslots/${C.id}`, { headers: H(csrf) });
    expect(single.status()).toBe(409);
    const sb = await single.json();
    expect(sb.code).toBe("session_delete_widens_questions");
    expect(sb.questions.map(x => x.id)).toEqual([q1]);   // Q2 keeps session B
    expect(sb.error).toContain("Q1 onlyC");
    expect(rawAll("SELECT id FROM competition_timeslots WHERE id=?", [C.id]).length).toBe(1);

    const bulk = await api.post(`/api/admin/competitions/${comp.id}/timeslots/bulk-delete`, { headers: H(csrf), data: { timeslotIds: [B.id, C.id] } });
    expect(bulk.status()).toBe(409);
    const bb = await bulk.json();
    expect(bb.code).toBe("session_delete_widens_questions");
    expect(bb.questions.map(x => x.id).sort()).toEqual([q1, q2].sort());
    expect(rawAll("SELECT id FROM competition_timeslots WHERE id IN (?,?)", [B.id, C.id]).length).toBe(2);
    expect(rowsFor(comp.id, q2).length).toBe(2);

    // Control: once Q1 has another upcoming session the same delete goes ahead.
    expect((await setSessions(api, csrf, comp.id, q1, [B.id, C.id])).ok()).toBeTruthy();
    const ok = await api.delete(`/api/admin/competitions/${comp.id}/timeslots/${C.id}`, { headers: H(csrf) });
    expect(ok.status(), await ok.text()).toBe(200);
    expect(rowsFor(comp.id, q1).map(r => r.timeslot_id)).toEqual([B.id]);
  });
});
