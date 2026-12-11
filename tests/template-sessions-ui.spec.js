"use strict";

// THE TEMPLATE EDITOR'S SESSIONS (owner decision, 10 Dec 2026: "templates/clones
// that keep sessions and each session's questions").
//
// A Competition template lists its sessions (name, start in minutes after the
// event's start, length; add, remove, move) and, beside each of its questions,
// the sessions asking it. A type without sessions shows the section read-only
// with the reason and sends none. A create from such a template opens the event
// form with the template's sessions as rows, and its save edits the sessions the
// spawn made rather than adding a second set. The section fits a 390 px phone and
// is axe-clean by day and night.
//
// Every fixture is the test's own, written through the API before the browser
// signs in (the built-in superadmin holds one session).
const { test, expect } = require("./isolated-test");
const { BASE, apiLogin, TEST_DB_PATH, settleFiniteAnimations } = require("./helpers");
const { adminLogin, AXE_GATED_IMPACTS } = require("./ui-admin-helpers");
const { H } = require("./event-admin-helpers");
const AxeBuilder = require("@axe-core/playwright").default;
const Database = require("better-sqlite3");

test.use({ baseURL: BASE });

const uniq = (p) => `${p} ${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const dbAll = (sql, ...a) => { const db = new Database(TEST_DB_PATH, { readonly: true }); try { return db.prepare(sql).all(...a); } finally { db.close(); } };
const dbGet = (sql, ...a) => dbAll(sql, ...a)[0];

async function bankQuestion(api, csrf, title) {
  const r = await api.post("/api/admin/tasks", { headers: H(csrf), data: { title, description: "<p>q</p>", difficulty: "easy", answer_type: "text", correct_answer: "win", status: "published" } });
  expect(r.ok(), `question: ${await r.text()}`).toBeTruthy();
  return (await r.json()).id;
}

/** A Competition template with three sessions; `qa` asked in A and C, `qb` in B, `qall` in every one. */
async function sessionedTemplate() {
  const { api, csrf } = await apiLogin("superadmin");
  try {
    const qa = { title: uniq("tsu-ac") }, qb = { title: uniq("tsu-b") }, qall = { title: uniq("tsu-all") };
    for (const q of [qa, qb, qall]) q.id = await bankQuestion(api, csrf, q.title);
    const name = uniq("TSU tpl");
    const r = await api.post("/api/admin/event-templates", { headers: H(csrf), data: {
      name, event_kind: "tournament", settings: { duration_minutes: 600 }, task_ids: [qa.id, qb.id, qall.id],
      sessions: [
        { name: "Morning", offset_minutes: 0, duration_minutes: 90, task_ids: [qa.id] },
        { name: "Midday", offset_minutes: 180, duration_minutes: 90, task_ids: [qb.id] },
        { name: "Evening", offset_minutes: 480, duration_minutes: 60, task_ids: [qa.id] },
      ],
    } });
    expect(r.status(), await r.text()).toBe(200);
    return { tpl: (await r.json()).template, qa, qb, qall, name };
  } finally { await api.dispose(); }
}

async function openTemplates(page) {
  await page.locator('button.admin-nav-item[data-tab-id="admin-templates-tab"]').click();
  await expect(page.locator("#tpl-list")).toBeVisible({ timeout: 15000 });
  await expect(page.locator("#tpl-list .tpl-row, #tpl-list-empty").first()).toBeVisible({ timeout: 15000 });
}
async function openEditorFor(page, name) {
  const row = page.locator("#tpl-list .tpl-row", { hasText: name });
  await expect(row).toHaveCount(1, { timeout: 10000 });
  await row.locator(".tpl-row-more").click();
  await page.locator('#kebab-portal [data-action="tpl-edit"]').click();
  const ed = page.locator("#tpl-editor");
  await expect(ed.locator("#tpl-ed-name")).toHaveValue(name, { timeout: 10000 });
  return ed;
}
const sessRows = (ed) => ed.locator("#tpl-ed-sessions .tpl-ed-sess");
/** The "Asked in" boxes of one listed question, in session order. */
const askedIn = (ed, title) => ed.locator("#tpl-ed-tasks .tpl-ed-task", { hasText: title }).locator(".tpl-ed-tsq input[type=checkbox]");

test.describe("Template editor: sessions", () => {
  test("an edit shows the stored sessions and each question's sessions; move, rename, untick and add are saved; a type without sessions sends none and says why", async ({ page }) => {
    test.setTimeout(120_000);
    const f = await sessionedTemplate();
    await adminLogin(page);
    await page.goto("/");
    await openTemplates(page);
    const ed = await openEditorFor(page, f.name);
    await expect(sessRows(ed)).toHaveCount(3);
    await expect(sessRows(ed).nth(1).locator('[data-sess-field="name"]')).toHaveValue("Midday");
    await expect(sessRows(ed).nth(2).locator('[data-sess-field="offset"]')).toHaveValue("480");
    // Each question's boxes say where it is asked.
    const boxState = async (title) => (await askedIn(ed, title).evaluateAll(els => els.map(e => e.checked)));
    expect(await boxState(f.qa.title), "A and C").toEqual([true, false, true]);
    expect(await boxState(f.qb.title), "B only").toEqual([false, true, false]);
    expect(await boxState(f.qall.title), "every session").toEqual([true, true, true]);
    // The last box of a question cannot be unticked: it stays, with the reason.
    await askedIn(ed, f.qb.title).nth(1).uncheck({ force: true }).catch(() => {});
    await expect(askedIn(ed, f.qb.title).nth(1), "the only session stays ticked").toBeChecked();
    await expect(ed.locator("#tpl-ed-tasks .tpl-ed-task", { hasText: f.qb.title }).locator("[data-tsq-why]")).toContainText("at least one session");

    // Move Evening above Midday: the question choices follow the session, and
    // focus stays on the moved session's button.
    await sessRows(ed).nth(2).locator('[data-tpl-sess-op="up"]').click();
    await expect(sessRows(ed).nth(1).locator('[data-sess-field="name"]')).toHaveValue("Evening");
    await expect(page.locator(":focus"), "focus stays on the moved session").toHaveAttribute("data-tpl-sess-op", "up");
    expect(await boxState(f.qa.title), "A's question follows Evening to the second place").toEqual([true, true, false]);
    // Rename, untick Morning for the shared question, add a fourth.
    await sessRows(ed).nth(0).locator('[data-sess-field="name"]').fill("Dawn");
    await expect(askedIn(ed, f.qall.title).nth(0), "the boxes follow the new name").toHaveAccessibleName(/^Dawn — ask/);
    await askedIn(ed, f.qall.title).nth(0).uncheck();
    await ed.locator("#tpl-ed-sess-add").click();
    await expect(sessRows(ed)).toHaveCount(4);
    await expect(page.locator(":focus"), "a new session's name takes focus").toHaveAttribute("data-sess-field", "name");
    await sessRows(ed).nth(3).locator('[data-sess-field="name"]').fill("Night");
    await expect(ed.locator("#tpl-ed-sum")).toContainText("4 sessions, each with its own questions");

    const put = page.waitForRequest((r) => r.method() === "PUT" && r.url().includes(`/api/admin/event-templates/${f.tpl.id}`));
    await ed.locator('button[type="submit"]').click();
    const body = JSON.parse((await put).postData() || "{}");
    expect(body.sessions.map(s => [s.name, s.offset_minutes, s.duration_minutes]))
      .toEqual([["Dawn", 0, 90], ["Evening", 480, 60], ["Midday", 180, 90], ["Night", 540, 60]]);
    await expect(ed).toHaveCount(0, { timeout: 10000 });
    const stored = JSON.parse(dbGet("SELECT sessions s FROM event_templates WHERE id=?", f.tpl.id).s);
    const where = (id) => stored.map((s, i) => (s.task_ids.includes(id) ? i : -1)).filter(i => i >= 0);
    expect(where(f.qa.id), "A's question in Dawn and Evening").toEqual([0, 1]);
    expect(where(f.qb.id), "B's in Midday").toEqual([2]);
    expect(where(f.qall.id), "the shared one in all but Dawn; once narrowed, a session added later does not ask it (the event model)").toEqual([1, 2]);

    // A type without sessions: read-only with the reason, and none sent.
    const ed2 = await openEditorFor(page, f.name);
    await ed2.locator("#tpl-ed-kind").selectOption("booth");
    await expect(ed2.locator('[data-why="sessions"]')).toContainText("has no sessions");
    await expect(ed2.locator('[data-why="sessions"]')).toContainText("not saved with this type");
    await expect(ed2.locator("#tpl-ed-sess-add")).toBeDisabled();
    await expect(sessRows(ed2).first().locator('[data-sess-field="name"]')).toBeDisabled();
    await expect(ed2.locator("#tpl-ed-tasks .tpl-ed-tsq"), "no session boxes for a type without sessions").toHaveCount(0);
    // CONTROL: back to a Competition, the rows and boxes are there again.
    await ed2.locator("#tpl-ed-kind").selectOption("tournament");
    await expect(ed2.locator("#tpl-ed-sess-add")).toBeEnabled();
    await expect(ed2.locator("#tpl-ed-tasks .tpl-ed-tsq").first()).toBeVisible();
    await ed2.locator("#tpl-ed-kind").selectOption("booth");
    const put2 = page.waitForRequest((r) => r.method() === "PUT" && r.url().includes(`/api/admin/event-templates/${f.tpl.id}`));
    await ed2.locator("#tpl-ed-duration").fill("60");
    await ed2.locator('button[type="submit"]').click();
    expect(JSON.parse((await put2).postData() || "{}").sessions, "a Booth Event template sends no sessions").toEqual([]);
    await expect(ed2).toHaveCount(0, { timeout: 10000 });
    expect(dbGet("SELECT event_kind k, sessions s FROM event_templates WHERE id=?", f.tpl.id)).toEqual({ k: "booth", s: "[]" });
  });

  test("one session is refused before sending; a removed session's questions go back to every session", async ({ page }) => {
    const f = await sessionedTemplate();
    await adminLogin(page);
    await page.goto("/");
    await openTemplates(page);
    const ed = await openEditorFor(page, f.name);
    // Remove Midday: B's question was asked only there, so it is asked everywhere.
    await sessRows(ed).nth(1).locator('[data-tpl-sess-op="remove"]').click();
    await expect(sessRows(ed)).toHaveCount(2);
    expect(await askedIn(ed, f.qb.title).evaluateAll(els => els.map(e => e.checked)), "every session").toEqual([true, true]);
    await sessRows(ed).nth(1).locator('[data-tpl-sess-op="remove"]').click();
    await expect(sessRows(ed)).toHaveCount(1);
    await expect(ed.locator("#tpl-ed-tasks .tpl-ed-tsq"), "one session: nothing to choose").toHaveCount(0);
    let sent = 0;
    page.on("request", (r) => { if (r.method() === "PUT" && r.url().includes("/api/admin/event-templates/")) sent++; });
    await ed.locator('button[type="submit"]').click();
    await expect(ed.locator("#tpl-ed-err")).toHaveText("A template holds two or more sessions, or none. Add another session, or remove this one.");
    expect(sent, "nothing was sent").toBe(0);
  });

  test("a create from a sessioned template opens with its sessions as rows; the save keeps the spawned ones (no second set), drops a removed row, and keeps each question's sessions", async ({ page }) => {
    test.setTimeout(120_000);
    const f = await sessionedTemplate();
    await adminLogin(page);
    await page.goto("/");
    await page.locator('button.admin-nav-item[data-tab-id="admin-templates-tab"]').click();
    await page.locator("#tpl-list .tpl-row").filter({ has: page.locator("button.card-open", { hasText: f.name }) }).locator("button.card-open").click();
    const form = page.locator("#comp-form-overlay");
    await expect(form.locator("#comp-name")).toBeVisible({ timeout: 15000 });
    await expect(form.locator("#comp-form-from")).toContainText("its 3 sessions with the questions each one asks");
    await expect(form.locator("#comp-mode-multi"), "multi-session mode").toBeChecked();
    const rows = form.locator("#comp-sessions-list .session-form-row");
    await expect(rows).toHaveCount(3);
    expect(await rows.locator(".ts-name").evaluateAll(els => els.map(e => e.value))).toEqual(["Morning", "Midday", "Evening"]);
    const evName = uniq("TSU event");
    await form.locator("#comp-name").fill(evName);
    // A template create ticks the qualifying questions; this test counts the
    // template's own questions, so it leaves them out.
    await form.locator("#comp-add-qualifying").uncheck();
    // Remove Evening (A+C's question keeps Morning), rename Midday.
    await rows.nth(2).locator('[data-action="session-form-row-remove"]').click();
    await expect(rows).toHaveCount(2);
    await rows.nth(1).locator(".ts-name").fill("Late shift");
    await page.locator('#comp-form-overlay [data-action="comp-save"]').click();
    await expect(page.locator("#modal-overlay.open #modal-title")).toHaveText(/^Create /, { timeout: 10000 });
    await page.locator("#modal-confirm-btn").click();
    await expect(form).toHaveCount(0, { timeout: 20000 });
    const ev = dbGet("SELECT id FROM competitions WHERE name=?", evName);
    expect(ev, "the event was made").toBeTruthy();
    const slots = dbAll("SELECT id, name, duration_minutes FROM competition_timeslots WHERE competition_id=? ORDER BY start_time", ev.id);
    expect(slots.map(s => [s.name, s.duration_minutes]), "the spawned sessions, edited, never a second set").toEqual([["Morning", 90], ["Late shift", 90]]);
    const rowsOf = dbAll("SELECT t.title, cts.timeslot_id FROM competition_task_sessions cts JOIN tasks t ON t.id=cts.task_id WHERE cts.competition_id=?", ev.id);
    expect(rowsOf.map(r => [r.title, slots.findIndex(s => s.id === r.timeslot_id)]).sort(), "A+C's question in Morning (Evening was removed), B's in the renamed Midday; the shared one in every session")
      .toEqual([[f.qa.title, 0], [f.qb.title, 1]].sort());
    expect(dbAll("SELECT 1 FROM competition_tasks WHERE competition_id=?", ev.id).length, "PRECONDITION: the three questions came with it").toBe(3);
  });

  test("the sessions section fits a 390 px phone with no sideways scroll", async ({ browser }) => {
    const f = await sessionedTemplate();
    const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    try {
      await adminLogin(page);
      await page.goto("/");
      await page.locator("#admin-mobile-menu-btn").click();
      await openTemplates(page);
      const ed = await openEditorFor(page, f.name);
      await ed.locator("#tpl-ed-sessions").scrollIntoViewIfNeeded();
      const g = await page.evaluate(() => {
        const form = document.querySelector("#tpl-editor form");
        const ctl = [...document.querySelectorAll("#tpl-ed-sessions input, #tpl-ed-sessions button, #tpl-ed-tasks .tpl-ed-tsq-opt")]
          .map((e) => { const r = e.getBoundingClientRect(); return { k: e.getAttribute("aria-label") || e.id || e.textContent.trim(), left: r.left, right: r.right, h: r.height }; });
        return { vw: window.innerWidth, docW: document.documentElement.scrollWidth, formSw: form.scrollWidth, formCw: form.clientWidth, ctl };
      });
      expect(g.docW, `no sideways page scroll: ${JSON.stringify(g)}`).toBeLessThanOrEqual(g.vw);
      expect(g.formSw, "the editor does not scroll sideways").toBeLessThanOrEqual(g.formCw + 1);
      expect(g.ctl.length, "PRECONDITION: the controls are measured").toBeGreaterThan(10);
      for (const c of g.ctl) {
        expect(c.left, `${c.k} is on screen`).toBeGreaterThanOrEqual(0);
        expect(c.right, `${c.k} is on screen`).toBeLessThanOrEqual(g.vw);
      }
      for (const c of g.ctl.filter(x => /^Move|^Remove|— ask/.test(x.k))) expect(c.h, `${c.k} is a 44 px target`).toBeGreaterThanOrEqual(44);
    } finally { await ctx.close(); }
  });

  test("the sessions section is axe-clean by day and night", async ({ browser }) => {
    test.setTimeout(90_000);
    const f = await sessionedTemplate();
    const out = [];
    for (const mode of ["light", "dark"]) {
      const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 }, colorScheme: mode, reducedMotion: "reduce" });
      await ctx.addInitScript((t) => { try { localStorage.setItem("hck-theme", t); } catch (_) { /* no storage */ } }, mode);
      const page = await ctx.newPage();
      try {
        await adminLogin(page);
        await page.goto("/");
        await openTemplates(page);
        const ed = await openEditorFor(page, f.name);
        expect(await page.evaluate(() => document.documentElement.dataset.theme), "PRECONDITION: the mode").toBe(mode);
        await settleFiniteAnimations(page);
        for (const sel of ['#tpl-editor [data-opt="sessions"]', "#tpl-ed-tasks"]) {
          const r = await new AxeBuilder({ page }).include(sel).withTags(["wcag2a", "wcag2aa"]).analyze();
          for (const v of r.violations.filter((x) => AXE_GATED_IMPACTS.has(x.impact))) out.push(`${mode} ${sel}: ${v.id} — ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
        }
        // And with a type that has no sessions (the read-only state).
        await ed.locator("#tpl-ed-kind").selectOption("booth");
        const r = await new AxeBuilder({ page }).include('#tpl-editor [data-opt="sessions"]').withTags(["wcag2a", "wcag2aa"]).analyze();
        for (const v of r.violations.filter((x) => AXE_GATED_IMPACTS.has(x.impact))) out.push(`${mode} read-only: ${v.id} — ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
      } finally { await ctx.close(); }
    }
    expect(out, out.join("\n")).toEqual([]);
  });
});
