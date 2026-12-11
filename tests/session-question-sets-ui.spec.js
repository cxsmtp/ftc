// @ts-check
//
// PER-SESSION QUESTION SETS AND THE RANKING CHOICE — the screens (owner
// decision, 27 Nov 2026). The rules are the server's (tests/session-question-
// sets.api.spec.js); this spec holds what an organiser and a participant meet:
//   * the event form's Ranking control (three choices) and its percentages box,
//     which is off while the choice has no overall board, and the save sending
//     the three stored fields;
//   * the workspace Questions section's Sessions chip on each of the event's
//     questions and its dialog, a started session's box fixed with its reason;
//   * the participant's leaderboard: their session's board and the overall
//     board beside it, ranked by percentages;
// each at 1440 and 390 px, scanned by axe (gated on impact).
const { test, expect } = require("./isolated-test");
const { BASE, codeLogin, settleFiniteAnimations } = require("./helpers");
const { adminLogin, openEventEdit, viewComp, clickTab, AxeBuilder, AXE_GATED_IMPACTS } = require("./ui-admin-helpers");
const { H, uniq, sa, makeParticipant, enrol, participantCtx, submit, rawAll } = require("./late-entry-fixture");
const { addQuestion, sessionEvent, setSessions, goLive, chooseSession, endAll } = require("./session-sets-fixture");

test.use({ baseURL: BASE });

async function scan(page, sel) {
  await settleFiniteAnimations(page);
  const r = await new AxeBuilder({ page }).include(sel).withTags(["wcag2a", "wcag2aa"]).analyze();
  return (r.violations || []).filter(v => AXE_GATED_IMPACTS.has(v.impact)).flatMap(v => v.nodes.map(n =>
    `[${v.impact}] ${v.id} — ${(n.target || []).join(" ")}: ${(n.failureSummary || "").replace(/\s+/g, " ").slice(0, 180)}`));
}
/** No sideways scroll: the page is no wider than the window. */
async function noSidewaysScroll(page, what) {
  const [sw, cw] = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
  expect(sw, `${what}: no sideways scroll`).toBeLessThanOrEqual(cw + 1);
}

test.describe("the event form's Ranking control", () => {
  for (const width of [1440, 390]) {
    test(`three choices, the percentages box follows them, and the save stores what was chosen (${width} px)`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 900 });
      const { api, csrf } = await sa();
      let ev;
      try { ev = await sessionEvent(api, csrf); } finally { await api.dispose(); }
      await adminLogin(page);
      await openEventEdit(page, ev.comp.name, { advanced: false });
      const form = page.locator("#comp-form-overlay");
      const sel = form.locator("#comp-lb-mode"), pct = form.locator("#comp-lb-percent"), note = form.locator("#comp-lb-mode-note");
      await sel.scrollIntoViewIfNeeded();
      await expect(sel.locator("option")).toHaveText(["A winner per session", "One overall winner", "Both: a winner per session and overall"]);
      await expect(sel, "an event that chose nothing ranks per session").toHaveValue("per_slot");
      await expect(pct, "percentages rank an overall board, so they are off here").toBeDisabled();
      await expect(note).toContainText("choose an overall winner (or both)");
      expect(await scan(page, "#comp-form-overlay .comp-form-ranking"), "the control passes axe").toEqual([]);
      await sel.selectOption("both");
      await expect(pct, "with an overall board the box can be ticked").toBeEnabled();
      await expect(note).toContainText("also ranked on one overall board");
      await pct.check();
      await noSidewaysScroll(page, "the form");
      let putBody = null;
      page.on("request", (r) => { if (r.method() === "PUT" && /^\/api\/admin\/competitions\/[^/]+$/.test(new URL(r.url()).pathname)) putBody = r.postDataJSON(); });
      await form.locator('[data-action="comp-save"]').click();
      await expect(page.locator("#modal-overlay.open #modal-title"), "the save asks first").toHaveText(/^Update /, { timeout: 10000 });
      await page.locator("#modal-confirm-btn").click();
      await expect(form).toHaveCount(0, { timeout: 15000 });
      expect(putBody && [putBody.leaderboard_mode, putBody.leaderboard_overall, putBody.leaderboard_percent], "the save sends the three fields").toEqual(["per_slot", true, true]);
      expect(rawAll("SELECT leaderboard_mode, leaderboard_overall, leaderboard_percent FROM competitions WHERE id=?", [ev.comp.id])[0])
        .toEqual({ leaderboard_mode: "per_slot", leaderboard_overall: 1, leaderboard_percent: 1 });
      // Back to a winner per session: the box unticks itself, and the save says so.
      await openEventEdit(page, ev.comp.name, { advanced: false });
      await expect(sel, "the form opens on what was stored").toHaveValue("both");
      await expect(pct).toBeChecked();
      await sel.selectOption("per_slot");
      await expect(pct).not.toBeChecked();
      await expect(pct).toBeDisabled();
    });
  }
});

test.describe("the Questions section's Sessions choice", () => {
  for (const width of [1440, 390]) {
    test(`each of the event's questions shows its sessions; the dialog changes them and a started session's box is fixed (${width} px)`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 900 });
      const { api, csrf } = await sa();
      let ev, qA, qAll;
      try {
        ev = await sessionEvent(api, csrf);
        qAll = await addQuestion(api, csrf, ev.comp.id, { title: `Everywhere ${uniq()}` });
        qA = await addQuestion(api, csrf, ev.comp.id, { title: `Morning only ${uniq()}` });
        expect((await setSessions(api, csrf, ev.comp.id, qA, [ev.slots[0].id])).ok()).toBeTruthy();
      } finally { await api.dispose(); }
      await adminLogin(page);
      await clickTab(page, "Events");
      await viewComp(page, ev.comp.name);
      // The Questions section: a tab on a wide screen, the Section sheet on a phone.
      await page.locator("#ws-record").waitFor({ state: "visible", timeout: 10000 });
      const tab = page.locator('#ws-tabs [data-section="admin-tasks-tab"]').first();
      if (await tab.isVisible().catch(() => false)) await tab.click();
      else {
        await page.locator("#ws-section-pick").click();
        await page.locator('#ws-section-sheet [data-section="admin-tasks-tab"]').first().click();
      }
      const chip = (t) => page.locator(`#admin-task-body button.session-chip[data-task-id="${t}"]`);
      await expect(chip(qAll), "a question in every session says so").toHaveText("All sessions");
      await expect(chip(qA), "a narrowed one names its sessions").toHaveText(ev.slots[0].name);
      await expect(chip(qA)).toHaveClass(/is-narrowed/);
      expect(await scan(page, "#admin-task-body"), "the chips pass axe").toEqual([]);
      // Open the dialog on the shared question and keep it to the second session.
      await chip(qAll).click();
      const dlg = page.locator("#task-sessions-overlay");
      await expect(dlg.locator(".tsq-box")).toHaveCount(2);
      await expect(dlg.locator(".tsq-box:checked"), "every session ticked").toHaveCount(2);
      // Geometry: each row is a small box, then the session's name on one line
      // beside it, the whole name inside the dialog (a box stretched across the
      // row once squeezed the name off its right edge).
      const geo = await dlg.evaluate((d) => {
        const box = d.querySelector(".picker-modal").getBoundingClientRect();
        return [...d.querySelectorAll(".picker-row")].map(r => {
          const cb = r.querySelector(".tsq-box").getBoundingClientRect(), nm = r.querySelector(".tsq-name").getBoundingClientRect();
          return { cbW: cb.width, nameLeftOfBox: nm.left - cb.right, nameRight: nm.right - box.right, nameH: nm.height, rowH: r.getBoundingClientRect().height };
        });
      });
      for (const g of geo) {
        expect(g.cbW, `the box is a box (${JSON.stringify(g)})`).toBeLessThan(40);
        expect(g.nameLeftOfBox, "the name follows the box").toBeGreaterThanOrEqual(0);
        expect(g.nameRight, "the name stays inside the dialog").toBeLessThanOrEqual(0);
        expect(g.nameH, "the name reads on one line").toBeLessThan(30);
      }
      expect(await scan(page, "#task-sessions-overlay"), "the dialog passes axe").toEqual([]);
      await noSidewaysScroll(page, "the dialog");
      // Unticking every box is refused in place.
      await dlg.locator(`.tsq-box[value="${ev.slots[0].id}"]`).uncheck();
      await dlg.locator(`.tsq-box[value="${ev.slots[1].id}"]`).uncheck();
      await expect(dlg.locator("#tsq-error")).toContainText("at least one session");
      await expect(dlg.locator("#tsq-save")).toBeDisabled();
      await dlg.locator(`.tsq-box[value="${ev.slots[1].id}"]`).check();
      await dlg.locator("#tsq-save").click();
      await expect(dlg).toHaveCount(0);
      await expect(chip(qAll), "the chip now names the one session").toHaveText(ev.slots[1].name);
      expect(rawAll("SELECT timeslot_id FROM competition_task_sessions WHERE competition_id=? AND task_id=?", [ev.comp.id, qAll]).map(r => r.timeslot_id))
        .toEqual([ev.slots[1].id]);
      // A started session's box is fixed, with its reason.
      await goLive(ev.comp.id, [ev.slots[0].id]);
      await page.evaluate(() => window.loadAdminTasks());
      await chip(qA).click();
      const box = dlg.locator(`.tsq-box[value="${ev.slots[0].id}"]`);
      await expect(box, "the running session keeps its questions").toBeDisabled();
      await expect(box).toBeChecked();
      await expect(dlg.locator(".picker-row").filter({ has: page.locator(`.tsq-box[value="${ev.slots[0].id}"]`) })).toContainText("Running: its questions are fixed");
      await dlg.locator('[data-action="overlay-close"]').click();
    });
  }
});

test.describe("the participant's leaderboard", () => {
  for (const width of [1440, 390]) {
    test(`their session's board and the overall board beside it, by percentages (${width} px)`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 900 });
      const { api, csrf } = await sa();
      const ctxs = [];
      let ev, pb;
      try {
        ev = await sessionEvent(api, csrf, { create: { leaderboard_mode: "per_slot", leaderboard_overall: true, leaderboard_percent: true } });
        const [A, B] = ev.slots;
        const easyA = await addQuestion(api, csrf, ev.comp.id, { difficulty: "easy" });
        const easyB = await addQuestion(api, csrf, ev.comp.id, { difficulty: "easy" });
        const hardB = await addQuestion(api, csrf, ev.comp.id, { difficulty: "hard" });
        expect((await setSessions(api, csrf, ev.comp.id, easyA, [A.id])).ok()).toBeTruthy();
        expect((await setSessions(api, csrf, ev.comp.id, easyB, [B.id])).ok()).toBeTruthy();
        expect((await setSessions(api, csrf, ev.comp.id, hardB, [B.id])).ok()).toBeTruthy();
        await goLive(ev.comp.id, [A.id, B.id]);
        const pa = await makeParticipant(api, csrf, `sqa${uniq()}`);
        pb = await makeParticipant(api, csrf, `sqb${uniq()}`);
        for (const [p, s, t] of [[pa, A, easyA], [pb, B, hardB]]) {
          await enrol(api, csrf, ev.comp.id, p.id);
          const c = await participantCtx(p.email, ev.comp.id);
          ctxs.push(c);
          await chooseSession(c, s.id);
          expect((await (await submit(c.api, c.csrf, t)).json()).correct).toBe(true);
        }
      } finally { for (const c of ctxs) await c.api.dispose(); await api.dispose(); }
      // B's own browser: sign in, enter the event and B's session, open the board.
      const { csrfToken } = await (await page.request.get("/api/csrf-token")).json();
      expect((await codeLogin(page.request, pb.email, H(csrfToken))).ok()).toBeTruthy();
      await page.goto("/");
      await page.locator("#nav-leaderboard:not([aria-disabled=true])").waitFor({ state: "visible", timeout: 20000 });
      await page.locator("#nav-leaderboard").click();
      await expect(page.locator("#lb-board-caption"), "the board above is B's session's").toContainText(`Your session: ${ev.slots[1].name}`);
      const overall = page.locator("#lb-overall-section");
      await expect(overall.locator("h3")).toHaveText("Overall");
      await expect(overall).toContainText("percentage of their own session’s points");
      const rows = overall.locator("tbody tr");
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0).locator(".lb-pct"), "A's 100% leads").toHaveText("100%");
      await expect(rows.nth(1).locator(".lb-pct"), "B's 75%, though B has more points").toHaveText("75%");
      await expect(rows.nth(1)).toHaveClass(/\bme\b/);
      await expect(rows.nth(1)).toContainText("150 pts");
      await noSidewaysScroll(page, "the leaderboard");
      expect(await scan(page, "#leaderboard-page"), "the leaderboard passes axe").toEqual([]);
    });
  }
});

// THE CERTIFICATE CARD on a board ranked by percentages (owner decision,
// 28 Nov 2026: "just show level"): it names the level the mint would issue
// and draws NO score figure, neither the live points nor a percentage.
test.describe("the leaderboard's certificate card and podium: just the level", () => {
  async function endedFor(create, nickTag) {
    const { api, csrf } = await sa();
    const ctxs = [];
    try {
      const ev = await sessionEvent(api, csrf, { create });
      const [A, B] = ev.slots;
      const qa = await addQuestion(api, csrf, ev.comp.id, { difficulty: "easy" });
      const qb = await addQuestion(api, csrf, ev.comp.id, { difficulty: "hard" });
      expect((await setSessions(api, csrf, ev.comp.id, qa, [A.id])).ok()).toBeTruthy();
      expect((await setSessions(api, csrf, ev.comp.id, qb, [B.id])).ok()).toBeTruthy();
      await goLive(ev.comp.id, [A.id, B.id]);
      const p = await makeParticipant(api, csrf, `${nickTag}${uniq()}`);
      await enrol(api, csrf, ev.comp.id, p.id);
      const c = await participantCtx(p.email, ev.comp.id);
      ctxs.push(c);
      await chooseSession(c, A.id);
      expect((await (await submit(c.api, c.csrf, qa)).json()).correct).toBe(true);
      await endAll(ev.comp.id);
      return { ev, p };
    } finally { for (const c of ctxs) await c.api.dispose(); await api.dispose(); }
  }
  async function openCard(page, p, compId) {
    const { csrfToken } = await (await page.request.get("/api/csrf-token")).json();
    expect((await codeLogin(page.request, p.email, H(csrfToken))).ok()).toBeTruthy();
    const tok = H((await (await page.request.get("/api/csrf-token")).json()).csrfToken);
    expect((await page.request.post("/api/select-competition", { headers: tok, data: { competitionId: compId } })).ok()).toBeTruthy();
    // The "event ended" popup would cover the board: dismissed, as a participant would.
    expect((await page.request.post("/api/dismiss-ended", { headers: tok })).ok()).toBeTruthy();
    await page.goto("/");
    await page.locator("#nav-leaderboard:not([aria-disabled=true])").waitFor({ state: "visible", timeout: 20000 });
    await page.locator("#nav-leaderboard").click();
    const card = page.locator("#lb-badge-cta");
    await expect(card.locator('[data-action="open-badge-share"]'), "PRECONDITION: the card offers the certificate, none held").toHaveText(/Get my certificate/);
    return card;
  }
  for (const width of [1440, 390]) {
    test(`a percentage board's card names the level and draws no score (${width} px)`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 900 });
      const { ev, p } = await endedFor({ leaderboard_mode: "global", leaderboard_percent: true }, "lvl");
      const card = await openCard(page, p, ev.comp.id);
      await expect(card.locator(".lb-cert-t"), "the level the mint would issue").toHaveText("1st Place — Overall");
      await expect(card.locator(".lb-cert-g"), "no score line on the rendition").toHaveCount(0);
      const text = await card.evaluate(el => el.textContent);
      expect(text, "no points figure anywhere on the card").not.toMatch(/\bpts\b|Points|\d+(\.\d+)?%/);
      await expect(card.locator(".lb-cert-kpis .eyebrow")).not.toContainText(["Points"]);
      // Geometry: the rendition still holds its name line, drawn and on screen.
      const box = await card.locator(".lb-cert-n").boundingBox();
      expect(box && box.width > 0 && box.height > 0, "the name is drawn").toBe(true);
      expect(await scan(page, "#lb-badge-cta"), "the card passes axe").toEqual([]);
      await noSidewaysScroll(page, "the leaderboard");
    });
  }
  // JUST THE LEVEL, WIDENED (owner decision, 11 Dec 2026: "just level on
  // certificates and podium"): a points board's card names the level too, a
  // HELD certificate's card shows its own label and date with no score, and
  // the podium's places carry no points or percentage, the plinth naming the
  // place. Each arm pairs the absence with what IS drawn.
  for (const width of [1440, 390]) {
    test(`a points board: the card names the level, the podium names the place, and neither shows a score (${width} px)`, async ({ page }) => {
      test.setTimeout(120_000);
      await page.setViewportSize({ width, height: 900 });
      const { ev, p } = await endedFor({ leaderboard_mode: "per_slot" }, "pts");
      const card = await openCard(page, p, ev.comp.id);
      await expect(card.locator(".lb-cert-t"), "the level the mint would issue").toHaveText("1st Place");
      await expect(card.locator(".lb-cert-g"), "no score line before issue").toHaveCount(0);
      expect(await card.evaluate(el => el.textContent), "no points figure on the card").not.toMatch(/\bpts\b|Points|\d+(\.\d+)?%/);
      await expect(card.locator(".lb-cert-kpis"), "Rank still shows").toContainText("Rank");
      const slot = page.locator("#podium-row .podium-slot.ps1");
      await expect(slot.locator(".podium-name"), "the podium draws the leader").toHaveText(/\S/);
      await expect(slot.locator(".podium-place"), "the plinth names the place").toHaveText("1st");
      await expect(slot.locator(".podium-word")).toHaveText("place");
      const podium = await page.locator("#podium-row").evaluate(el => el.textContent);
      expect(podium, "no score on the podium").not.toMatch(/\bpts\b|\b50\b|\d+(\.\d+)?%/);
      await expect(slot.locator(".podium-pts"), "no score element").toHaveCount(0);
      // Geometry: the plinth's words sit inside the plinth, the steps descend.
      const g = await page.locator("#podium-row").evaluate(row => {
        const out = {};
        for (const b of row.querySelectorAll(".podium-block")) {
          const r = b.getBoundingClientRect(), t = b.querySelector(".podium-place").getBoundingClientRect(), w = b.querySelector(".podium-word").getBoundingClientRect();
          out[b.className.match(/p\d/)[0]] = { h: r.height, inside: t.top >= r.top - 0.5 && w.bottom <= r.bottom + 0.5 && t.left >= r.left - 0.5 && w.right <= r.right + 0.5 && t.right <= r.right + 0.5, wordW: w.width };
        }
        return out;
      });
      expect(g.p1 && g.p1.inside && g.p1.wordW > 0, `the plinth's words fit inside it: ${JSON.stringify(g)}`).toBe(true);
      expect(await scan(page, "#leaderboard-page"), "the board passes axe").toEqual([]);
      await noSidewaysScroll(page, "the leaderboard");
    });
  }
  test("a held certificate's card shows its label and date, never its score (1440 px)", async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const { ev, p } = await endedFor({ leaderboard_mode: "global", leaderboard_percent: true }, "held");
    await openCard(page, p, ev.comp.id);
    const tok = H((await (await page.request.get("/api/csrf-token")).json()).csrfToken);
    const mint = await page.request.post(`/api/competitions/${ev.comp.id}/badge`, { headers: tok, data: {} });
    expect(mint.ok(), `PRECONDITION: the certificate is issued: ${await mint.text()}`).toBeTruthy();
    const mine = await (await page.request.get("/api/me/certificates")).json();
    const held = (mine.certificates || []).find(c => c.competitionId === ev.comp.id);
    expect(held && held.scoreLabel, `PRECONDITION: the certificate itself holds a percentage: ${JSON.stringify(held)}`).toMatch(/%/);
    await page.reload();
    await page.locator("#nav-leaderboard:not([aria-disabled=true])").waitFor({ state: "visible", timeout: 20000 });
    await page.locator("#nav-leaderboard").click();
    const card = page.locator("#lb-badge-cta");
    await expect(card.locator(".lb-cert-dl"), "the card holds the certificate").toBeVisible();
    await expect(card.locator(".lb-cert-t")).toHaveText(held.label);
    await expect(card.locator(".lb-cert-g"), "its issue date").toHaveText(held.dateLabel);
    expect(await card.evaluate(el => el.textContent), "no score on a held certificate's card").not.toMatch(/\bpts\b|Points|\d+(\.\d+)?%/);
    expect(await scan(page, "#lb-badge-cta"), "the card passes axe").toEqual([]);
  });
});
