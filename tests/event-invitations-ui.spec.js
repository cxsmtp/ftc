"use strict";

// AN EVENT'S INVITATIONS IN THE WORKSPACE (public/js/features/event-invitations.js):
// the Participants section's Invitations card.
//   • it lists the event's invitations with their status (a decoy event's never),
//     and says why Re-send is not offered inside the ten minutes after a send;
//   • Re-send asks, sends, and (the shared relay is dead) shows the link to share
//     by hand; Cancel asks, and the row then reads Cancelled;
//   • it is not on the cross-event People page;
//   • at 390 px it is cards with no sideways scroll; axe finds nothing gated;
//   • screenshots at 1440 (day and night) and 390 go to SHOTS_DIR when set.

const fs = require("fs");
const path = require("path");
const { test, expect } = require("./isolated-test");
const { apiLogin, BASE, TEST_DB_PATH, settleFiniteAnimations } = require("./helpers");
const { adminLogin, AxeBuilder, AXE_GATED_IMPACTS } = require("./ui-admin-helpers");
const { H, uniq, makeCompetition } = require("./event-admin-helpers");

test.use({ baseURL: BASE });

const SHOTS = process.env.SHOTS_DIR || null;
function sql(fn) {
  const Database = require("better-sqlite3");
  const db = new Database(TEST_DB_PATH);
  try { return fn(db); } finally { db.close(); }
}
const rewind = (email) => sql(db => db.prepare("UPDATE invitations SET last_sent_at=? WHERE email=?").run(new Date(Date.now() - 11 * 60_000).toISOString(), email));

let W;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  const s = await apiLogin("superadmin");
  try {
    const mine = await makeCompetition(s.api, s.csrf, "inv-ui");
    const decoy = await makeCompetition(s.api, s.csrf, "inv-ui-decoy");
    const t = uniq("x").replace(/[^a-z0-9]/gi, "").slice(-8).toLowerCase();
    const a = `alexandra.vanderberg-${t}@example-corporation.com`, b = `both-${t}@acme.com`, c = `gone-${t}@acme.com`, d = `decoy-${t}@acme.com`;
    for (const [emails, ids] of [[[a, c], [mine.id]], [[b], [mine.id, decoy.id]], [[d], [decoy.id]]]) {
      const r = await s.api.post("/api/admin/invitations", { headers: H(s.csrf), data: { emails, competitionIds: ids } });
      expect(r.ok(), await r.text()).toBeTruthy();
    }
    rewind(c);
    const key = (await (await s.api.get(`/api/admin/competitions/${mine.id}/invitations`)).json()).invitations.find(x => x.email === c).key;
    const cx = await s.api.post(`/api/admin/competitions/${mine.id}/invitations/${key}/cancel`, { headers: H(s.csrf), data: {} });
    expect(cx.ok(), await cx.text()).toBeTruthy();
    W = { mine, decoy, a, b, c, d };
  } finally { await s.api.dispose(); }
});

async function openInvitations(page) {
  await expect.poll(() => page.evaluate((id) => (window.adminCompetitionsData || []).some(c => c.id === id), W.mine.id),
    { timeout: 15000, message: "the events model holds the event" }).toBe(true);
  await page.evaluate(({ id, n }) => window.openEventWorkspace(id, n, { tab: "admin-participants-tab" }), { id: W.mine.id, n: W.mine.name });
  await expect(page.locator("#ws-invitations")).toBeVisible({ timeout: 15000 });
  await expect(page.locator("#ws-inv-table tbody tr")).toHaveCount(3, { timeout: 15000 });
}
const row = (page, email) => page.locator("#ws-inv-table tbody tr", { hasText: email });

test("the list, Re-send and Cancel, and not on the cross-event People page", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await adminLogin(page);
  await openInvitations(page);
  await expect(page.locator("#ws-inv-table"), "the decoy's invitation is not listed").not.toContainText(W.d);
  await expect(row(page, W.c)).toContainText("Cancelled");
  await expect(row(page, W.b), "another event the invitation names").toContainText(W.decoy.name);
  // Inside ten minutes of its send: no Re-send, and the reason is shown.
  await expect(row(page, W.a).locator('[data-action="ws-inv-resend"]')).toHaveCount(0);
  await expect(row(page, W.a)).toContainText("Sent less than 10 minutes ago");
  await expect(page.locator("#ws-inv-summary")).toContainText("3 invitations");

  if (SHOTS) {
    fs.mkdirSync(SHOTS, { recursive: true });
    await settleFiniteAnimations(page);
    for (const scheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.waitForTimeout(150);
      await page.locator("#ws-invitations").screenshot({ path: path.join(SHOTS, `invitations-1440-${scheme}.png`) });
    }
    await page.emulateMedia({ colorScheme: "light" });
  }

  // Re-send once the clock allows: asks, then (dead relay) offers the link by hand.
  rewind(W.a);
  await page.locator('[data-action="ws-inv-refresh"]').click();
  const resend = row(page, W.a).locator('[data-action="ws-inv-resend"]');
  await expect(resend).toBeVisible();
  await expect(resend).toHaveAttribute("aria-label", new RegExp(`^Re-send — invitation to ${W.a.replace(/[.]/g, "\\.")}`));
  await resend.click();
  await expect(page.locator("#modal-title")).toHaveText("Re-send this invitation?");
  await page.locator("#modal-confirm-btn").click();
  await expect(page.locator("#modal-title")).toHaveText("The email could not be sent", { timeout: 20000 });
  await expect(page.locator("#modal-body")).toContainText("/register?invitation=");
  await page.locator("#modal-confirm-btn").click();
  await expect(row(page, W.a)).toContainText("Not delivered");

  // Cancel: asks (naming the other event it stays open for), then reads Cancelled.
  await row(page, W.b).locator('[data-action="ws-inv-cancel"]').click();
  await expect(page.locator("#modal-body")).toContainText("stays open for the other event");
  await page.locator("#modal-confirm-btn").click();
  await expect(row(page, W.b)).toContainText("Cancelled", { timeout: 15000 });
  await expect(row(page, W.b).locator('[data-action="ws-inv-cancel"]')).toHaveCount(0);

  // axe, gated on impact.
  await settleFiniteAnimations(page);
  const r = await new AxeBuilder({ page }).include("#ws-invitations").withTags(["wcag2a", "wcag2aa"]).analyze();
  const bad = r.violations.filter(v => AXE_GATED_IMPACTS.has(v.impact)).map(v => `${v.id}: ${v.nodes.map(n => n.target.join(" ")).join(", ")}`);
  expect(bad).toEqual([]);

  // The cross-event People page has no such card.
  await page.evaluate(() => window.adminTab(null, "admin-participants-tab"));
  await expect.poll(() => page.evaluate(() => window.S ? !window.S.adminSelectedCompetitionId : !document.querySelector("#admin-workspace:not([hidden])"))).toBe(true);
  await expect(page.locator("#ws-invitations")).toBeHidden();
});

test("at 390 px the list is cards with every control on screen and no sideways scroll", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await adminLogin(page);
  await openInvitations(page);
  await page.locator("#ws-invitations").scrollIntoViewIfNeeded();
  const g = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const cells = [...document.querySelectorAll("#ws-inv-table tbody td")].filter(td => td.getBoundingClientRect().width);
    return {
      vw, docW: document.documentElement.scrollWidth,
      right: [...document.querySelectorAll("#ws-invitations button")].filter(b => getComputedStyle(b).visibility === "visible" && !b.closest("thead")).map(b => b.getBoundingClientRect()).filter(r => r.width).map(r => Math.round(r.right)),
      unlabelled: cells.filter(td => !td.hasAttribute("data-label")).length, cells: cells.length,
    };
  });
  expect(g.cells, "PRECONDITION: the cards are drawn").toBeGreaterThan(0);
  expect(g.docW, JSON.stringify(g)).toBeLessThanOrEqual(g.vw);
  for (const r of g.right) expect(r, JSON.stringify(g)).toBeLessThanOrEqual(g.vw);
  expect(g.unlabelled, "every card cell carries its column's label").toBe(0);
  if (SHOTS) {
    fs.mkdirSync(SHOTS, { recursive: true });
    await settleFiniteAnimations(page);
    // The viewport (the workspace strip stays stuck over the top of the page).
    await page.evaluate(() => { const h = document.getElementById("ws-invitations-title"); window.scrollTo(0, window.scrollY + h.getBoundingClientRect().top - 220); });
    await page.screenshot({ path: path.join(SHOTS, "invitations-390-light.png") });
  }
});
