// @ts-check
//
// SETTINGS → BACKUPS ON SCREEN (v9.10.0; features/backups-admin.js, the header's
// #backup-banner in features/admin-alerts.js). Held here:
//   • a superadmin: the card says the key is not saved and so does the header
//     banner; Show the key shows it (and Download saves it), "I have saved it"
//     records it and the banner goes; Back up now adds a row; Restore… on a row,
//     with no email choice, says what is missing and stages nothing; with one,
//     after the confirmation, the card and the banner say a restore is waiting,
//     and Cancel the restore puts the form back;
//   • an administrator (no ops.backup), at 390 px: the facts, no key and no
//     button, the reason in words, nothing scrolling sideways;
//   • the card and the banner are axe-clean in every look, by day and night.
const { test, expect } = require("./isolated-test");
const { BASE, PARTICIPANT_PASS, apiLogin, settleFiniteAnimations } = require("./helpers");
const { adminLogin, loginViaApi, clickTab, openSettingsSection, AXE_GATED_IMPACTS } = require("./ui-admin-helpers");
const { H, makeParticipant } = require("./event-admin-helpers");
const AxeBuilder = require("@axe-core/playwright").default;
const { looks } = require("../scripts/theme/looks");
const fs = require("fs");

test.use({ baseURL: BASE, viewport: { width: 1440, height: 900 } });
test.describe.configure({ mode: "serial" });

const U = {};
test.beforeAll(async () => {
  test.setTimeout(120_000);
  const { api: sa, csrf } = await apiLogin("superadmin");
  try {
    U.admin = await makeParticipant(sa, csrf, "bkuiadmin");
    const a = await sa.patch(`/api/admin/users/${U.admin.id}/role`, { headers: H(csrf), data: { role: "admin" } });
    expect(a.ok(), await a.text()).toBeTruthy();
    // The key exists (the first scheduled backup makes it on a real server; none
    // runs under test), so there is a key to save and a banner saying so.
    const k = await sa.post("/api/admin/backups/key/reveal", { headers: H(csrf), data: {} });
    expect(k.ok(), await k.text()).toBeTruthy();
  } finally { await sa.dispose(); }
});

async function openBackups(page) {
  await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
  await clickTab(page, "settings");
  await openSettingsSection(page, "backups");
  const card = page.locator("#backups-card");
  await expect(card.locator("#backups-body .settings-facts-list").first()).toBeVisible({ timeout: 15000 });
  return card;
}

test("a superadmin saves the key, backs up, stages a restore and cancels it", async ({ page }) => {
  test.setTimeout(120_000);
  await adminLogin(page);
  const card = await openBackups(page);
  const banner = page.locator("#backup-banner");
  await expect(banner).toBeVisible({ timeout: 25000 });
  await expect(banner).toContainText("The backup key is not saved yet.");
  await expect(card).toContainText("Save this key now.");

  await card.locator("[data-action='backups-key-show']").click();
  const keyText = card.locator("#backup-key-text");
  await expect(keyText).toHaveText(/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
  const key = await keyText.textContent();
  const [dl] = await Promise.all([page.waitForEvent("download"), card.locator("[data-action='backups-key-download']").click()]);
  expect(dl.suggestedFilename()).toBe("backup-key.txt");
  expect(fs.readFileSync(await dl.path(), "utf8")).toContain(key);
  await card.locator("[data-action='backups-key-saved']").click();
  await expect(card.locator("#backup-key-text")).toHaveCount(0);
  await expect(card).toContainText("Saved ");
  await expect(card.locator("[data-action='backups-key-show']")).toHaveText("Show the key");
  await expect(banner, "the banner goes once the key is saved").toBeHidden({ timeout: 15000 });

  await card.locator("[data-action='backups-run']").click();
  const rows = card.locator("table[data-tcols='backups'] tbody tr");
  await expect(rows).toHaveCount(1, { timeout: 20000 });
  await expect(rows.first()).toContainText("Server key");

  await rows.first().locator("[data-action='backups-restore-pick']").click();
  await expect(card.locator("#backups-restore-source")).toContainText("Restoring the backup made");
  await card.locator("[data-action='backups-restore-submit']").click();
  await expect(card.locator("#backups-restore-result")).toHaveText("Choose what happens to email first.");
  await expect(page.locator("#modal-overlay.open"), "nothing asked before the choice").toHaveCount(0);
  await card.locator("input[name='backups-mail'][value='mark_sent']").check();
  await card.locator("[data-action='backups-restore-submit']").click();
  await expect(page.locator("#modal-title")).toHaveText("Restore this backup?");
  await page.locator("#modal-confirm-btn").click();
  await expect(card).toContainText("A restore is waiting for the next start.", { timeout: 20000 });
  await expect(card).toContainText("treat it as already sent");
  await expect(card.locator("[data-action='backups-restart']"), "the shared server cannot be restarted from here").toHaveCount(0);
  await expect(card).toContainText("This server cannot be restarted from here");
  await expect(banner).toContainText("A restore is waiting.", { timeout: 25000 });

  await card.locator("[data-action='backups-restore-cancel']").click();
  await page.locator("#modal-confirm-btn").click();
  await expect(card.locator("[data-action='backups-restore-submit']")).toBeVisible({ timeout: 15000 });
  await expect(banner).toBeHidden({ timeout: 15000 });
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(over).toBeLessThanOrEqual(0);
});

test("an administrator reads the facts and who may act, at 390 px", async ({ browser }) => {
  test.setTimeout(90_000);
  const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await ctx.newPage();
  try {
    await loginViaApi(page, U.admin.email, PARTICIPANT_PASS);
    await page.goto("/");
    const card = await openBackups(page);
    await expect(card).toContainText("Encrypted with this server’s backup key.");
    await expect(card).toContainText("A superadmin has saved the key.");
    await expect(card).toContainText("Only a superadmin can restore a backup.");
    for (const a of ["backups-run", "backups-key-show", "backups-download", "backups-restore-pick", "backups-restore-submit"]) {
      await expect(card.locator(`[data-action='${a}']`), a).toHaveCount(0);
    }
    await expect(page.locator("#backup-banner")).toBeHidden();
    const s = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, vw: window.innerWidth }));
    expect(s.sw, "no sideways scroll").toBeLessThanOrEqual(s.vw);
  } finally { await ctx.close(); }
});

const COMBOS = Object.keys(looks).flatMap((id) => ["light", "dark"].map((mode) => ({ id, mode })));
test("the card and the banner are axe-clean in every look, by day and night", async ({ browser }) => {
  test.setTimeout(240_000);
  // A restore waiting, so the banner and the card's waiting state are both on screen.
  const { api: sa, csrf } = await apiLogin("superadmin");
  try {
    const list = (await (await sa.get("/api/admin/backups")).json()).backups;
    expect(list.length, "PRECONDITION: a backup from the first test").toBeGreaterThan(0);
    const st = await sa.post(`/api/admin/backups/${list[0].name}/restore`, { headers: H(csrf), data: { confirm: "restore", mail_choice: "resend" } });
    expect(st.ok(), await st.text()).toBeTruthy();
  } finally { await sa.dispose(); }
  const out = [];
  try {
    for (const c of COMBOS) {
      const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 }, colorScheme: c.mode, reducedMotion: "reduce" });
      await ctx.addInitScript(([l, t]) => { try { localStorage.setItem("hck-look", l); localStorage.setItem("hck-theme", t); } catch (_) { /* no storage */ } }, [c.id, c.mode]);
      const page = await ctx.newPage();
      try {
        await adminLogin(page);
        const card = await openBackups(page);
        await expect(card).toContainText("A restore is waiting for the next start.");
        await expect(page.locator("#backup-banner")).toBeVisible({ timeout: 25000 });
        const got = await page.evaluate(() => [document.documentElement.dataset.look, document.documentElement.dataset.theme]);
        expect(got, "PRECONDITION: the page wears this look and mode").toEqual([c.id, c.mode]);
        await settleFiniteAnimations(page);
        for (const sel of ["#backups-card", "#backup-banner"]) {
          const r = await new AxeBuilder({ page }).include(sel).withTags(["wcag2a", "wcag2aa"]).analyze();
          for (const v of r.violations.filter((x) => AXE_GATED_IMPACTS.has(x.impact))) out.push(`${sel} ${c.id}/${c.mode}: ${v.id} — ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
        }
      } finally { await ctx.close(); }
    }
  } finally {
    const { api, csrf: c2 } = await apiLogin("superadmin");
    try { await api.delete("/api/admin/backups/restore", { headers: H(c2) }); } finally { await api.dispose(); }
  }
  expect(out, out.join("\n")).toEqual([]);
});
