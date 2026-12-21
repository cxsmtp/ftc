// @ts-check
//
// CONNECTION SAFETY ON SCREEN (v9.9.0): the header's connection chips, their
// dialog, the one-time notice of a connection put back, and the "How to fix it"
// boxes in Settings (features/admin-alerts.js, features/settings-admin.js,
// ui/fix-box.js). The shared test server's mail relay is dead by design, so a
// check of it fails for real with "refused"; a Checkmarx One answer is
// simulated through the test hook (its sign-in host cannot be reached).
//
// Held here:
//   • the Email chip says its state in words whenever it is not working; Check
//     now in its dialog checks for real and the chip follows; the dialog then
//     carries the "How to fix it" box;
//   • a rolled-back Checkmarx One key: the notice opens once, with the box, Got
//     it dismisses it for good; the Checkmarx One chip appears once a key is set;
//   • Settings → Email (SMTP): Check now shows the box; a failed "Test with these
//     values" shows its own box under the form; the Checkmarx One card says "Key
//     saved", never "Connected", with its check and box;
//   • 390 px: the chips are dots in 44 px squares and nothing scrolls sideways;
//   • axe-clean (the header, the dialog, the notice, the card) in every look, by
//     day and night.
const { test, expect } = require("./isolated-test");
const { BASE, apiLogin, settleFiniteAnimations } = require("./helpers");
const { adminLogin, openSettingsSection, AXE_GATED_IMPACTS } = require("./ui-admin-helpers");
const { H } = require("./event-admin-helpers");
const AxeBuilder = require("@axe-core/playwright").default;
const { looks } = require("../scripts/theme/looks");

const T = Date.now().toString(36);
function fakeKey(tenant) {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b({ alg: "HS256", typ: "JWT" })}.${b({ iss: `https://deu.iam.checkmarx.net/auth/realms/${tenant}`, sub: "x" })}.c2ln`;
}

/** Sets a default key that passed, then a second that failed as a change: a rollback notice. */
async function rollBackAKey() {
  const { api: sa, csrf } = await apiLogin("superadmin");
  try {
    await sa.put("/api/admin/default-cxone", { headers: H(csrf), data: { cxone_api_key: fakeKey(`uigood${T}`), cxone_group_name: "" } });
    await sa.post("/api/test/connection-check", { headers: H(csrf), data: { topic: "cxone", simulate: { status: 200 } } });
    await sa.put("/api/admin/default-cxone", { headers: H(csrf), data: { cxone_api_key: fakeKey(`uibad${T}`), cxone_group_name: "" } });
    const r = await (await sa.post("/api/test/connection-check", { headers: H(csrf), data: { topic: "cxone", afterChange: true, simulate: { status: 401 } } })).json();
    expect(r.rolled_back, "PRECONDITION: the key was rolled back").toBe(true);
  } finally { await sa.dispose(); }
}
async function dismissEveryNotice() {
  const { api: sa, csrf } = await apiLogin("superadmin");
  try {
    const a = await (await sa.get("/api/admin/alerts")).json();
    for (const n of a.connection_notices || []) await sa.post(`/api/admin/connection-notices/${n.id}/seen`, { headers: H(csrf) });
  } finally { await sa.dispose(); }
}

test.use({ baseURL: BASE, viewport: { width: 1440, height: 900 } });
test.describe.configure({ mode: "serial" });

test("the Email chip: its state in words, Check now in its dialog, and the box once it fails", async ({ page }) => {
  await dismissEveryNotice();
  await adminLogin(page);
  await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
  const chip = page.locator("#conn-chips .conn-chip[data-topic='email']");
  await expect(chip).toBeVisible({ timeout: 25000 });
  // No Checkmarx One key is set: no chip for it.
  await expect(page.locator("#conn-chips .conn-chip[data-topic='cxone']")).toHaveCount(0);
  // A fresh server has not checked its relay yet.
  await expect(chip).toHaveAttribute("data-state", "unknown");
  await expect(chip.locator(".conn-chip-state"), "no words while nothing is wrong").toHaveCount(0);
  await expect(chip).toHaveAccessibleName("Email — not checked yet, show details");
  await chip.click();
  await expect(page.locator("#modal-box")).toContainText("Not checked yet");
  await page.locator("#modal-box").getByRole("button", { name: "Check now" }).click();
  await expect(chip).toHaveAttribute("data-state", "failing", { timeout: 15000 });
  await expect(chip.locator(".conn-chip-state")).toHaveText("not working");
  await expect(chip, "the accessible name opens with the shown words").toHaveAccessibleName("Email · not working — show details");
  await chip.click();
  const box = page.locator("#modal-box .fix-box");
  await expect(box).toBeVisible();
  await expect(box).toHaveAttribute("data-fix-code", "refused");
  await expect(box.locator(".fix-steps li").first()).toContainText("port");
  await expect(box.locator("details.fix-facts")).toContainText("What was tried");
  await page.locator("#modal-box").getByRole("button", { name: "Close" }).click();
});

test("a rolled-back key: the notice opens once with its box, and Got it dismisses it for good", async ({ page }) => {
  await rollBackAKey();
  await adminLogin(page);
  await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
  const modal = page.locator("#modal-box");
  await expect(modal).toContainText("The previous Checkmarx One key is back in use", { timeout: 25000 });
  await expect(modal).toContainText(`uibad${T}`);
  await expect(modal).toContainText(`uigood${T}`);
  await expect(modal.locator(".fix-box")).toHaveAttribute("data-fix-code", "key_refused");
  await expect(page.locator("#conn-chips .conn-chip[data-topic='cxone']"), "a key is set: its chip shows").toBeVisible();
  await modal.getByRole("button", { name: "Got it" }).click();
  await expect(page.locator("#modal-overlay")).not.toHaveClass(/active/);
  const tick = page.waitForResponse((r) => r.url().endsWith("/api/admin/alerts") && r.status() === 200, { timeout: 30000 });
  await page.reload();
  const body = await (await tick).json();
  expect(body.connection_notices, "the server sends no notice this admin dismissed").toEqual([]);
  // The chips and the notice are painted in the same turn of the tick: once the
  // chips are drawn, a notice would already be open.
  await expect(page.locator("#conn-chips .conn-chip[data-topic='email']")).toBeVisible({ timeout: 25000 });
  await expect(page.locator("#modal-box")).not.toContainText("is back in use");
});

test("Settings: Check now and a failed test show how to fix it; the key card says Key saved", async ({ page }) => {
  await adminLogin(page);
  await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
  await page.locator("button.admin-nav-item[data-tab-id='admin-settings-tab']").click();
  await openSettingsSection(page, "email");
  const card = page.locator("#smtp-settings-card");
  await card.locator("[data-action='connection-check'][data-topic='email']").click();
  await expect(card.locator("#smtp-fix")).toHaveAttribute("data-fix-code", "refused", { timeout: 15000 });
  await card.locator("#smtp-change summary").click();
  await card.locator("#smtp-host").fill("127.0.0.1");
  await card.locator("#smtp-port").fill("9");
  await card.locator("#smtp-username").fill("");
  await card.locator("#smtp-test-to").fill("tester@acme.test");
  await card.locator("[data-action='smtp-test']").click();
  await expect(card.locator("#smtp-test-fix")).toBeVisible({ timeout: 20000 });
  await expect(card.locator("#smtp-test-fix .fix-problem")).not.toBeEmpty();

  await openSettingsSection(page, "general");
  const cx = page.locator("#cxone-card");
  await expect(cx.locator(".cxone-status-banner-state")).toHaveText("Key saved");
  await expect(cx).not.toContainText("Connected");
  await expect(cx.locator("#cxone-check [data-action='connection-check'][data-topic='cxone']")).toBeVisible();
});

test("390 px: the chips are dots in 44 px squares and nothing scrolls sideways", async ({ browser }) => {
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  try {
    await adminLogin(page);
    await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
    const chip = page.locator("#conn-chips .conn-chip").first();
    await expect(chip).toBeVisible({ timeout: 25000 });
    const g = await chip.evaluate((el) => { const r = el.getBoundingClientRect(); const lab = el.querySelector(".conn-chip-label").getBoundingClientRect(); return { w: r.width, h: r.height, lab: lab.width }; });
    expect(g.w).toBeGreaterThanOrEqual(44);
    expect(g.h).toBeGreaterThanOrEqual(44);
    expect(g.w, "a dot, not a word").toBeLessThan(60);
    expect(g.lab, "the name is for screen readers only").toBeLessThanOrEqual(1);
    const s = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, vw: window.innerWidth }));
    expect(s.sw).toBeLessThanOrEqual(s.vw);
  } finally { await ctx.close(); }
});

const COMBOS = Object.keys(looks).flatMap((id) => ["light", "dark"].map((mode) => ({ id, mode })));
test("the chips, their dialog and the Settings box are axe-clean in every look, by day and night", async ({ browser }) => {
  test.setTimeout(180_000);
  const out = [];
  for (const c of COMBOS) {
    const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 }, colorScheme: c.mode, reducedMotion: "reduce" });
    await ctx.addInitScript(([l, t]) => { try { localStorage.setItem("hck-look", l); localStorage.setItem("hck-theme", t); } catch (_) { /* no storage */ } }, [c.id, c.mode]);
    const page = await ctx.newPage();
    const scan = async (sel, what) => {
      const got = await page.evaluate(() => [document.documentElement.dataset.look, document.documentElement.dataset.theme]);
      expect(got, "PRECONDITION: the page wears this look and mode").toEqual([c.id, c.mode]);
      await settleFiniteAnimations(page);
      const r = await new AxeBuilder({ page }).include(sel).withTags(["wcag2a", "wcag2aa"]).analyze();
      for (const v of r.violations.filter((x) => AXE_GATED_IMPACTS.has(x.impact))) out.push(`${what} ${c.id}/${c.mode}: ${v.id} — ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
    };
    try {
      await adminLogin(page);
      await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
      const chip = page.locator("#conn-chips .conn-chip[data-topic='email']");
      await expect(chip).toHaveAttribute("data-state", "failing", { timeout: 25000 });
      await scan("#conn-chips", "chips");
      await chip.click();
      await expect(page.locator("#modal-box .fix-box")).toBeVisible();
      await scan("#modal-box", "dialog");
      await page.locator("#modal-box").getByRole("button", { name: "Close" }).click();
      await page.locator("button.admin-nav-item[data-tab-id='admin-settings-tab']").click();
      await openSettingsSection(page, "email");
      await expect(page.locator("#smtp-fix")).toBeVisible({ timeout: 15000 });
      await scan("#smtp-settings-card", "settings");
    } finally { await ctx.close(); }
  }
  expect(out, out.join("\n")).toEqual([]);
});
