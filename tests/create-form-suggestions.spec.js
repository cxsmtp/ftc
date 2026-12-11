"use strict";

// THE CREATE FORM FROM A RECOMMENDED SETUP (template cleanup, owner's brief,
// 11 Dec 2026): it opens at the next 08:30 with no name, the qualifying box
// ticked, and four bank questions suggested, one per topic from easy to hard,
// each tickable and swappable; the ticked ones are added to the new event.
//   • GET /api/admin/tasks/suggestions — the pool. Asked by value against
//     decoys: a draft, a hidden question, a qualifying one, an event's own
//     copy, a locked one (kept for a superadmin only) and, for a Booth Event,
//     a file-answer and a `needs:` question (both kept for a Competition: the
//     control that fit, not the decoy, is why). An unknown type is 400. An
//     event admin's pool is their visible bank only (scope by value).
//   • pickSuggested / swapSuggested (ui/task-search.js): distinct topics,
//     easy to hard, a swap never repeats a chosen question.
//   • The form: 08:30 and a blank name on a template create, "now" on a blank
//     one (the control); four distinct-topic suggestions from the pool, none a
//     decoy; Swap changes one; the event holds exactly the ticked ones.

const path = require("path");
const { pathToFileURL } = require("url");
const { test, expect } = require("./isolated-test");
const { adminLogin, openCompCreateForm } = require("./ui-admin-helpers");
const { apiLogin, BASE, PARTICIPANT_PASS } = require("./helpers");
const { H, uniq, makeTask, makeCompetition, makeParticipant, grantEventAdmin, assignTask } = require("./event-admin-helpers");

test.use({ baseURL: BASE });

let sa, csrf;
const fx = {};
test.beforeAll(async () => {
  ({ api: sa, csrf } = await apiLogin("superadmin"));
  const topic = async (name) => {
    const r = await sa.post("/api/admin/topics", { headers: H(csrf), data: { name: uniq(name) } });
    expect(r.status(), await r.text()).toBe(201);
    return (await r.json()).id;
  };
  fx.topics = {};
  for (const n of ["Sug SAST", "Sug SCA", "Sug IaC", "Sug Secrets", "Sug API"]) fx.topics[n] = await topic(n);
  const q = (label, difficulty, t, extra = {}) => makeTask(sa, csrf, label, { difficulty, topic_id: fx.topics[t], ...extra });
  fx.good = [
    await q("sug easy sast", "easy", "Sug SAST"),
    await q("sug easy sca", "easy", "Sug SCA"),
    await q("sug med iac", "medium", "Sug IaC"),
    await q("sug med secrets", "medium", "Sug Secrets"),
    await q("sug hard api", "hard", "Sug API"),
    await q("sug hard sast", "hard", "Sug SAST"),
  ];
  fx.draft = await q("sug draft", "easy", "Sug SCA", { status: "draft" });
  fx.hidden = await q("sug hidden", "easy", "Sug SCA");
  expect((await sa.patch(`/api/admin/tasks/${fx.hidden.id}/visibility`, { headers: H(csrf), data: {} })).ok(), "hide it").toBeTruthy();
  fx.file = await q("sug file", "medium", "Sug IaC", { answer_type: "file", correct_answer: "x" });
  fx.needs = await q("sug needs", "medium", "Sug IaC");
  expect((await sa.post(`/api/admin/tasks/${fx.needs.id}/tags`, { headers: H(csrf), data: { tag: "needs:docker" } })).ok()).toBeTruthy();
  fx.qual = await makeTask(sa, csrf, "sug qual", { answer_type: "any", correct_answer: "", choices: [{ text: "Few" }, { text: "Many" }] });
  expect((await sa.post(`/api/admin/tasks/${fx.qual.id}/tags`, { headers: H(csrf), data: { tag: "qualifying:budget" } })).ok()).toBeTruthy();
  fx.locked = await q("sug locked", "hard", "Sug API");
  expect((await sa.post(`/api/admin/tasks/${fx.locked.id}/lock`, { headers: H(csrf), data: {} })).ok()).toBeTruthy();
  // An event's own copy: assigning a bank question makes one.
  fx.ownerComp = await makeCompetition(sa, csrf, "sug owner");
  await assignTask(sa, csrf, fx.good[0].id, [fx.ownerComp.id]);
});
test.afterAll(async () => { await sa?.dispose(); });

const poolOf = async (api, kind) => {
  const r = await api.get(`/api/admin/tasks/suggestions?kind=${kind}`);
  expect(r.status(), await r.text()).toBe(200);
  return (await r.json()).questions;
};

test.describe("The suggestions pool", () => {
  test("holds only what an event of the type can take, by value, with each decoy's control", async () => {
    const booth = (await poolOf(sa, "booth")).map(q => q.id);
    const comp = (await poolOf(sa, "tournament")).map(q => q.id);
    for (const g of fx.good) expect(booth, `${g.title} is offered`).toContain(g.id);
    for (const [why, d] of [["a draft", fx.draft], ["a hidden question", fx.hidden], ["a qualifying question", fx.qual]]) {
      expect(booth, `${why} is never offered`).not.toContain(d.id);
      expect(comp, `${why} is never offered (Competition)`).not.toContain(d.id);
    }
    expect(booth, "a file answer does not fit a Booth Event").not.toContain(fx.file.id);
    expect(booth, "nor a needs: question").not.toContain(fx.needs.id);
    expect(comp, "CONTROL: a Competition takes the file answer").toContain(fx.file.id);
    expect(comp, "CONTROL: and the needs: question").toContain(fx.needs.id);
    expect(booth, "the built-in superadmin is offered the locked question").toContain(fx.locked.id);
    // Only bank questions: the event's own copy of good[0] is not.
    const all = await (await sa.get("/api/admin/tasks")).json();
    const copies = all.filter(t => t.owner_competition_id === fx.ownerComp.id).map(t => t.id);
    expect(copies.length, "PRECONDITION: the event holds its own copy").toBeGreaterThan(0);
    for (const c of copies) expect(booth, "an event's own copy is never offered").not.toContain(c);
    // Easy, then medium, then hard.
    const rank = { easy: 0, medium: 1, hard: 2 };
    const levels = (await poolOf(sa, "booth")).map(q => rank[q.difficulty]);
    expect(levels, "ordered easy to hard").toEqual([...levels].sort((a, b) => a - b));
    const bad = await sa.get("/api/admin/tasks/suggestions?kind=hackathon");
    expect(bad.status()).toBe(400);
    expect((await bad.json()).code).toBe("kind_required");
    expect((await sa.get("/api/admin/tasks/suggestions")).status(), "no type named").toBe(400);
  });

  test("a regular admin is not offered a locked question; an event admin only their visible bank", async () => {
    const adm = await makeParticipant(sa, csrf, "sugadmin");
    expect((await sa.post(`/api/admin/participants/${adm.id}/role`, { headers: H(csrf), data: { role: "admin" } })).ok()).toBeTruthy();
    const a = await apiLogin(adm.email, PARTICIPANT_PASS);
    try {
      const ids = (await poolOf(a.api, "booth")).map(q => q.id);
      expect(ids, "a regular admin is not offered the locked question").not.toContain(fx.locked.id);
      expect(ids, "CONTROL: an ordinary one is").toContain(fx.good[1].id);
    } finally { await a.api.dispose(); }

    const comp = await makeCompetition(sa, csrf, "sugea");
    const ea = await makeParticipant(sa, csrf, "sugea");
    await grantEventAdmin(sa, csrf, comp.id, ea.id);
    const held = await makeTask(sa, csrf, "sug ea held", { difficulty: "easy" });
    await assignTask(sa, csrf, held.id, [comp.id]);
    const e = await apiLogin(ea.email, PARTICIPANT_PASS);
    try {
      const ids = (await poolOf(e.api, "booth")).map(q => q.id);
      expect(ids, "a bank question their event holds is visible to them").toContain(held.id);
      expect(ids, "another organiser's bank question is not").not.toContain(fx.good[1].id);
    } finally { await e.api.dispose(); }
  });
});

test.describe("Picking and swapping", () => {
  test("one per topic, easy to hard; a swap brings in another question", async () => {
    const mod = await import(pathToFileURL(path.join(__dirname, "..", "public", "js", "ui", "task-search.js")).href);
    const pool = [
      { id: "a", difficulty: "easy", topic_id: "x" }, { id: "b", difficulty: "easy", topic_id: "x" },
      { id: "c", difficulty: "medium", topic_id: "y" }, { id: "d", difficulty: "medium", topic_id: "z" },
      { id: "e", difficulty: "hard", topic_id: "y" }, { id: "f", difficulty: "hard", topic_id: "w" },
    ];
    const got = mod.pickSuggested(pool, 4);
    expect(got.map(q => q.id), "four, easy to hard, no topic twice").toEqual(["a", "c", "d", "f"]);
    const swapped = mod.swapSuggested(pool, got, 0);
    expect(swapped && swapped.id, "the easy one swaps for the other easy question").toBe("b");
    expect(mod.pickSuggested(pool.slice(0, 2), 4).map(q => q.id), "a small bank gives what it has").toEqual(["a", "b"]);
    expect(mod.swapSuggested(pool.slice(0, 1), [pool[0]], 0), "nothing else to swap to").toBeNull();
  });
});

test.describe("The form", () => {
  test("a recommended setup opens at 08:30 with no name and four suggestions; the event holds the ticked ones", async ({ page }) => {
    test.setTimeout(120_000);
    await adminLogin(page);
    // CONTROL: a blank create keeps "now" and suggests nothing.
    await openCompCreateForm(page, "booth", { advanced: false });
    const form = page.locator("#comp-form-overlay");
    const off = await form.evaluate((f) => Math.abs(new Date(`${f.querySelector("#comp-date").value}T${f.querySelector("#comp-time").value}`).getTime() - Date.now()));
    expect(off, "CONTROL: a blank create starts now, not at 08:30").toBeLessThan(5 * 60_000);
    await expect(form.locator("#comp-suggest"), "CONTROL: no suggestions on a blank create").toHaveCount(0);
    await form.locator('[data-action="overlay-close"]').click();
    await expect(form).toHaveCount(0);

    await page.locator('#tpl-kind-cards .tpl-kind[data-kind="booth"] button[data-action="tpl-pick"]').click();
    await expect(form).toBeVisible({ timeout: 10000 });
    await expect(form.locator("#comp-name"), "no name: the setup's name is not the event's").toHaveValue("");
    await expect(form.locator("#comp-time"), "the start is 08:30").toHaveValue("08:30");
    const want = await page.evaluate(() => { const d = new Date(); const at = new Date(d); at.setHours(8, 30, 0, 0); if (at <= d) at.setDate(at.getDate() + 1); const p = (n) => String(n).padStart(2, "0"); return `${at.getFullYear()}-${p(at.getMonth() + 1)}-${p(at.getDate())}`; });
    await expect(form.locator("#comp-date"), "today while 08:30 is ahead, else tomorrow").toHaveValue(want);
    await expect(form.locator("#comp-add-qualifying")).toBeChecked();

    const boxes = form.locator("#comp-suggest-list input[data-suggest-id]");
    await expect(boxes).toHaveCount(4, { timeout: 10000 });
    const pool = await poolOf(page.request, "booth");
    const byId = new Map(pool.map(q => [q.id, q]));
    const shown = async () => boxes.evaluateAll(bs => bs.map(b => b.dataset.suggestId));
    let ids = await shown();
    for (const id of ids) expect(byId.has(id), `${id} comes from the server's pool`).toBe(true);
    const keys = ids.map(id => byId.get(id).topic_id || `q:${id}`);
    expect(new Set(keys).size, "no topic twice").toBe(4);
    const rank = { easy: 0, medium: 1, hard: 2 };
    const lv = ids.map(id => rank[byId.get(id).difficulty]);
    expect(lv, "easy to hard").toEqual([...lv].sort((a, b) => a - b));
    for (const d of [fx.file, fx.needs, fx.qual, fx.draft, fx.hidden]) expect(ids, `${d.title} is never suggested`).not.toContain(d.id);

    // Swap the second; it is replaced by a question not already shown.
    const before = ids.slice();
    await form.locator('[data-action="comp-suggest-swap"][data-index="1"]').click();
    await expect.poll(async () => (await shown())[1]).not.toBe(before[1]);
    ids = await shown();
    expect(new Set(ids).size, "still four different questions").toBe(4);
    expect(ids.filter((id, i) => i !== 1), "the others stay").toEqual(before.filter((id, i) => i !== 1));

    // Untick the last; create; the event holds exactly the three ticked.
    await boxes.nth(3).uncheck();
    const ticked = ids.slice(0, 3), unticked = ids[3];
    const evName = uniq("Sug booth");
    await form.locator("#comp-name").fill(evName);
    await form.locator('[data-action="comp-save"]').click();
    await page.locator("#modal-overlay.open").waitFor({ state: "visible", timeout: 10000 });
    await page.locator("#modal-confirm-btn").click();
    await expect(form).toHaveCount(0, { timeout: 20000 });
    const ev = (await (await page.request.get("/api/admin/competitions")).json()).find(c => c.name === evName);
    expect(ev, "the event exists").toBeTruthy();
    expect(ev.start_time.slice(11, 16) === "08:30" || new Date(ev.start_time).getHours() === 8, "it starts at 08:30").toBe(true);
    await expect.poll(async () => {
      const all = await (await page.request.get("/api/admin/tasks")).json();
      const quick = (t) => (t.tags || []).some(tg => String(tg).startsWith("qualifying:"));
      return all.filter(t => !t.owner_competition_id && !quick(t) && (t.competitions || []).some(c => c.id === ev.id)).map(t => t.id).sort();
    }, { timeout: 10000, message: "the event holds the ticked suggestions" }).toEqual([...ticked].sort());
    const all = await (await page.request.get("/api/admin/tasks")).json();
    const un = all.find(t => t.id === unticked);
    expect((un.competitions || []).map(c => c.id), "the unticked one is not on the event").not.toContain(ev.id);
  });
});
