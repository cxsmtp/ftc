// @ts-check
//
// THE ISSUED LIST'S BULK RE-SEND (owner decision, 10 Dec 2026).
//
// The workspace Certificates section's Issued table
// (public/js/features/certificate-wizard.js) carries a box per live row, a
// Select all in the heading, a selection bar ("N selected", Re-send email,
// Clear selection) and "Re-send to everyone not yet emailed (N)". Held here:
//   • ticking two rows and pressing Re-send email asks first, naming the count,
//     then sends exactly those holders (`scope:"selected"`, their ids, read off
//     the request) and toasts every count the answer gives (the test server's
//     relay is dead by design, so the sends FAIL, and the toast says so);
//   • Select all ticks every live row on screen; Clear selection hides the bar;
//   • "everyone not yet emailed" sends `scope:"unsent"`, and Cancel sends nothing;
//   • withheld with its reason for a competitor (the section's read-only list);
//   • at 390 px the rows are cards with their boxes, the bar is on screen, the
//     page does not scroll sideways, and axe passes the section with the bar up.
// Screenshots (1440 light and dark, 390) go to SHOTS_DIR when it is set.

const { test, expect } = require("./isolated-test");
const fs = require("fs");
const path = require("path");
const { apiLogin, BASE, PARTICIPANT_PASS, gradingHashFor, settleFiniteAnimations, appearanceSettled } = require("./helpers");
const { adminLogin, AxeBuilder, AXE_GATED_IMPACTS } = require("./ui-admin-helpers");
const { H, makeParticipant, makeTask, assignTask, enrol } = require("./event-admin-helpers");

test.use({ baseURL: BASE, viewport: { width: 1440, height: 900 } });

const STAMP = Date.now().toString(36);
let EV;
const HOLDERS = [];

// A live Program (no all-solved end, so it stays live) whose three learners each
// finish and collect their completion certificate: three live rows, none emailed.
test.beforeAll(async () => {
  test.setTimeout(120_000);
  const sa = await apiLogin("superadmin");
  const sessions = [];
  try {
    const r = await sa.api.post("/api/admin/competitions", { headers: H(sa.csrf), data: {
      name: `Bulk resend ${STAMP}`, event_kind: "program", timezone: "UTC",
      start_time: new Date(Date.now() - 600_000).toISOString(),
      deadline_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    } });
    expect(r.status(), await r.text()).toBe(200);
    EV = (await r.json()).competition;
    const t = await makeTask(sa.api, sa.csrf, "bulkresend", { correct_answer: "right" });
    await assignTask(sa.api, sa.csrf, t.id, [EV.id]);
    for (let i = 0; i < 3; i++) {
      const p = await makeParticipant(sa.api, sa.csrf, `bulkres${i}`);
      await enrol(sa.api, sa.csrf, EV.id, [p.id]);
      const s = await apiLogin(p.email, PARTICIPANT_PASS);
      sessions.push(s);
      expect((await s.api.post("/api/select-competition", { headers: H(s.csrf), data: { competitionId: EV.id } })).ok()).toBeTruthy();
      const sub = await s.api.post(`/api/tasks/${t.id}/submit`, { headers: H(s.csrf), data: { answer: "right", gradingHash: await gradingHashFor(s.api, t.id) } });
      expect(sub.ok(), await sub.text()).toBeTruthy();
      const mint = await s.api.post(`/api/competitions/${EV.id}/badge`, { headers: H(s.csrf), data: {} });
      expect(mint.ok(), await mint.text()).toBeTruthy();
      HOLDERS.push(p);
    }
    const list = await (await sa.api.get(`/api/admin/competitions/${EV.id}/certificates`)).json();
    expect(list.certificates.length, "PRECONDITION: three certificates").toBe(3);
    expect(list.certificates.every(c => !c.emailStatus), "PRECONDITION: none emailed yet").toBe(true);
  } finally {
    for (const x of sessions) await x.api.dispose();
    await sa.api.dispose();
  }
});

async function openCerts(page) {
  await expect.poll(() => page.evaluate((id) => (window.adminCompetitionsData || []).some(c => c.id === id), EV.id),
    { timeout: 15000, message: "the events model holds the event" }).toBe(true);
  await page.evaluate(({ id, n }) => window.openEventWorkspace(id, n, { tab: "admin-event-certs-tab" }), { id: EV.id, n: EV.name });
  const issued = page.locator("#ws-certs-issued");
  await expect(issued.locator(".ic-title")).toHaveText("3 certificates", { timeout: 15000 });
  return issued;
}

/** Bulk re-send requests the page sends, with their bodies. */
function watchBulk(page) {
  const sent = [];
  page.on("request", (rq) => { if (rq.method() === "POST" && /\/certificates\/resend-bulk$/.test(rq.url())) sent.push(rq.postDataJSON()); });
  return sent;
}

async function shot(page, name) {
  const dir = process.env.SHOTS_DIR;
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true });
  await settleFiniteAnimations(page);
  // The viewport, with the list's heading just under the sticky chrome: an
  // element shot taller than the window paints the sticky header over it.
  await page.locator("#ws-certs-issued").evaluate((el) => { el.scrollIntoView({ block: "start" }); window.scrollBy(0, -170); });
  await page.screenshot({ path: path.join(dir, name) });
}

test("ticking rows, then Re-send email: asked first with the count, sends exactly those holders, toasts every count; Select all and Clear selection", async ({ page }) => {
  await adminLogin(page);
  const sent = watchBulk(page);
  const issued = await openCerts(page);
  const boxes = issued.locator("input[data-ic-pick]");
  await expect(boxes).toHaveCount(3);
  const bar = issued.locator(".ic-selection-bar");
  await expect(bar, "no bar before anything is ticked").toBeHidden();
  await expect(issued.getByRole("button", { name: "Re-send to everyone not yet emailed (3)" })).toBeEnabled();

  await boxes.nth(0).check();
  await boxes.nth(2).check();
  await expect(bar).toBeVisible();
  await expect(bar.locator("[data-ic-sel-count]")).toHaveText("2 selected");
  const ids = await boxes.evaluateAll((els) => els.filter(e => /** @type {HTMLInputElement} */ (e).checked).map(e => /** @type {HTMLInputElement} */ (e).value));
  expect(ids).toHaveLength(2);
  // Geometry (1440): each live row's actions sit on ONE line, not a stack of
  // four, and every row stays short.
  const rowGeo = await issued.locator("tbody tr").evaluateAll((trs) => trs.map((tr) => {
    const tops = [...tr.querySelectorAll("td.ic-acts .btn")].map((b) => Math.round(b.getBoundingClientRect().top));
    return { buttons: tops.length, lines: new Set(tops).size, h: Math.round(tr.getBoundingClientRect().height) };
  }));
  expect(rowGeo.length).toBe(3);
  for (const g of rowGeo) { expect(g.buttons).toBe(4); expect(g.lines, JSON.stringify(rowGeo)).toBe(1); expect(g.h).toBeLessThan(110); }
  await appearanceSettled(page);
  await page.emulateMedia({ colorScheme: "light" });
  await shot(page, "issued-selection-1440-light.png");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"));
  await shot(page, "issued-selection-1440-dark.png");
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));

  // axe on the section with the bar up.
  await settleFiniteAnimations(page);
  const ax = await new AxeBuilder({ page }).include("#ws-certs-issued").withTags(["wcag2a", "wcag2aa"]).analyze();
  expect((ax.violations || []).filter(v => AXE_GATED_IMPACTS.has(v.impact)).map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`)).toEqual([]);

  // Cancel sends nothing.
  await bar.getByRole("button", { name: "Re-send email" }).click();
  await expect(page.locator("#modal-title")).toHaveText("Re-send 2 certificate emails?");
  await page.locator("#modal-cancel-btn").click();
  expect(sent, "Cancel sends nothing").toEqual([]);

  // Confirm: exactly the ticked holders, then the toast speaks the counts.
  await bar.getByRole("button", { name: "Re-send email" }).click();
  await expect(page.locator("#modal-title")).toHaveText("Re-send 2 certificate emails?");
  await expect(page.locator("#modal-body")).toContainText("blocked, denied or not approved is skipped");
  await page.locator("#modal-confirm-btn").click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].scope).toBe("selected");
  expect([...sent[0].userIds].sort()).toEqual([...ids].sort());
  // The test server's relay is dead: each send fails, and the toast says so.
  await expect(page.locator(".toast").filter({ hasText: "Certificate emails:" })).toContainText("0 emailed, 2 failed", { timeout: 20000 });
  // Redrawn from the server: the two rows now read failed, the third untouched.
  await expect(issued.locator("td[data-label='Email']").filter({ hasText: "Email failed" })).toHaveCount(2, { timeout: 15000 });
  await expect(issued.locator(".ic-selection-bar"), "the redrawn list starts with nothing selected").toBeHidden();

  // Select all ticks every live row on screen; Clear selection hides the bar.
  await issued.locator("input[data-ic-pick-all]").check();
  await expect(issued.locator("input[data-ic-pick]:checked")).toHaveCount(3);
  await expect(issued.locator("[data-ic-sel-count]")).toHaveText("3 selected");
  await issued.getByRole("button", { name: "Clear selection" }).click();
  await expect(issued.locator("input[data-ic-pick]:checked")).toHaveCount(0);
  await expect(issued.locator(".ic-selection-bar")).toBeHidden();

  // "Everyone not yet emailed": the failed two and the never-sent one, scope unsent.
  await issued.getByRole("button", { name: "Re-send to everyone not yet emailed (3)" }).click();
  await expect(page.locator("#modal-title")).toHaveText("Re-send 3 certificate emails?");
  await page.locator("#modal-confirm-btn").click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toEqual({ scope: "unsent" });
  await expect(page.locator(".toast").filter({ hasText: "3 failed" })).toBeVisible({ timeout: 20000 });
});

test("a competitor's read-only list offers no selection and says why", async ({ page }) => {
  await adminLogin(page);
  await openCerts(page);
  await page.evaluate((id) => window.renderIssuedCertificates(document.getElementById("ws-certs-issued"), { compId: id, readOnly: true }), EV.id);
  const issued = page.locator("#ws-certs-issued");
  await expect(issued.locator(".ic-why-bulk")).toHaveText(/You compete in this event/);
  await expect(issued.locator("input[data-ic-pick], input[data-ic-pick-all], [data-ic-bulk]")).toHaveCount(0);
  await expect(issued.getByRole("button", { name: /^Re-send/ })).toHaveCount(0);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test("rows are cards with their boxes; the bar is on screen; no sideways scroll", async ({ page }) => {
    await adminLogin(page);
    const issued = await openCerts(page);
    const boxes = issued.locator("input[data-ic-pick]");
    await expect(boxes).toHaveCount(3);
    await boxes.nth(1).check();
    const bar = issued.locator(".ic-selection-bar");
    await expect(bar).toBeVisible();
    const bb = await bar.boundingBox();
    expect(bb && bb.y + bb.height <= 844 && bb.y >= 0, `the fixed bar is on screen: ${JSON.stringify(bb)}`).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), "no sideways scroll").toBe(true);
    await expect(issued.locator("td[data-label='Holder']").first()).toBeVisible();
    await shot(page, "issued-selection-390.png");
  });
});
