"use strict";

// GET HELP IN THE APP (features/support.js). Held, by value:
//
//   • A participant raises a support case from the account menu's Get help: the
//     form asks the kind, priority (a case only), title and message; the server
//     row holds what was typed; the dialog then shows the conversation, and a
//     reply is added and read back. The list names the request.
//   • The built-in superadmin's account menu has no Get help (it has no
//     address); a participant's has (CONTROL).
//   • The Support page (sidebar) lists the request for the team; opening it
//     shows the requester and the conversation; an answer and a status change
//     are made and read back from the server; Open requests hides a completed
//     one, All requests shows it. An event admin has no Support item.
//   • Email mode (Settings → Get help, saved through the card): New request
//     offers a ready-made email to the address, and raises nothing.
//   • A link from a support email (/?help=<id>) opens that request.
//   • The dialog, the Support page and the Settings section are axe-clean in
//     every look by day and night; nothing scrolls sideways at 390 px.

const { test, expect } = require("./isolated-test");
const { BASE, apiLogin, TEST_DB_PATH, settleFiniteAnimations } = require("./helpers");
const { adminLogin, loginViaApi, openSettingsSection, AXE_GATED_IMPACTS } = require("./ui-admin-helpers");
const { pressAccountMenuItem, openAccountMenu } = require("./chrome-helpers");
const { H, uniq, makeParticipant, makeCompetition } = require("./event-admin-helpers");
const AxeBuilder = require("@axe-core/playwright").default;
const { looks } = require("../scripts/theme/looks");

test.use({ baseURL: BASE, viewport: { width: 1440, height: 900 } });

const T = uniq("supu").replace(/[^a-zA-Z0-9]/g, "").slice(-10);
const W = {};

function ro(fn) {
  const Database = require("better-sqlite3");
  const db = new Database(TEST_DB_PATH, { readonly: true });
  try { return fn(db); } finally { db.close(); }
}
async function call(api, csrf, method, url, data) {
  const r = await api.fetch(url, { method, headers: H(csrf), ...(data === undefined ? {} : { data }) });
  let body = null;
  try { body = await r.json(); } catch (_) { body = null; }
  return { status: r.status(), body };
}

test.beforeAll(async () => {
  test.setTimeout(120_000);
  const s = await apiLogin("superadmin");
  try {
    W.p = await makeParticipant(s.api, s.csrf, `supp${T}`);
    W.q = await makeParticipant(s.api, s.csrf, `supq${T}`);
    W.comp = await makeCompetition(s.api, s.csrf, `supev${T}`);
    W.ea = await makeParticipant(s.api, s.csrf, `supea${T}`);
    const g = await call(s.api, s.csrf, "POST", `/api/admin/competitions/${W.comp.id}/admins`, { userId: W.ea.id });
    expect(g.status, JSON.stringify(g.body)).toBe(200);
    // A request by q, for the team's views.
    const q = await apiLogin(W.q.email);
    const r = await call(q.api, q.csrf, "POST", "/api/support", { kind: "case", priority: "high", subject: `Scores frozen ${T}`, text: "The board stopped.\nSecond line." });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    W.req = r.body.request;
    await q.api.dispose();
  } finally { await s.api.dispose(); }
});

async function participantPage(page, email) {
  await loginViaApi(page, email);
  await page.goto("/");
  await expect(page.locator("#main-nav .nav-btn").first()).toBeVisible({ timeout: 30000 });
}

async function openSupportPage(page) {
  await adminLogin(page);
  await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
  await page.locator("button.admin-nav-item[data-tab-id='admin-support-tab']").click();
  await expect(page.locator("#admin-support-tab")).toBeVisible();
}

test("a participant raises a support case from Get help and adds to it", async ({ page }) => {
  await participantPage(page, W.p.email);
  await pressAccountMenuItem(page, "open-get-help");
  const dlg = page.locator("#support-overlay");
  await expect(dlg.getByText("You have not raised any requests yet.")).toBeVisible();
  await dlg.getByRole("button", { name: "New request" }).click();
  await expect(page.locator("#sup-priority-group")).toBeVisible();
  await page.locator("input[name='sup-kind'][value='enhancement']").check();
  await expect(page.locator("#sup-priority-group"), "an enhancement has no priority").toBeHidden();
  await page.locator("input[name='sup-kind'][value='case']").check();
  await page.locator("#sup-priority").selectOption("urgent");
  const title = `Cannot submit ${T}`;
  await page.locator("#sup-subject").fill(title);
  await page.locator("#sup-text").fill("The Submit button does nothing.\nTried twice.");
  await dlg.getByRole("button", { name: "Send request" }).click();
  await expect(dlg.locator(".sup-msg-text")).toHaveText("The Submit button does nothing.\nTried twice.");
  const row = ro(db => db.prepare("SELECT id, kind, priority, status, subject FROM support_requests WHERE requester_id=?").get(W.p.id));
  expect(row).toMatchObject({ kind: "case", priority: "urgent", status: "new", subject: title });
  await expect(dlg.locator(".sup-facts")).toContainText(row.id);

  await page.locator("#sup-reply").fill(`More detail ${T}`);
  await dlg.getByRole("button", { name: "Send message" }).click();
  await expect(dlg.locator(".sup-msg-text").last()).toHaveText(`More detail ${T}`);
  expect(ro(db => db.prepare("SELECT COUNT(*) n FROM support_messages WHERE request_id=?").get(row.id).n)).toBe(2);

  await dlg.getByRole("button", { name: "All requests" }).click();
  await expect(dlg.locator(".sup-row").filter({ hasText: title })).toHaveCount(1);
  await expect(dlg.locator(".sup-row").filter({ hasText: "Scores frozen" }), "another person's request is not listed").toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dlg).toHaveCount(0);
});

test("the built-in superadmin's account menu has no Get help; a participant's has", async ({ page, browser }) => {
  await adminLogin(page);
  await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
  const menu = await openAccountMenu(page);
  await expect(menu.locator("[data-action='help-open']"), "CONTROL: the menu is open").toHaveCount(1);
  await expect(menu.locator("[data-action='open-get-help']")).toHaveCount(0);
  const ctx = await browser.newContext({ baseURL: BASE });
  const p2 = await ctx.newPage();
  try {
    await participantPage(p2, W.q.email);
    const m2 = await openAccountMenu(p2);
    await expect(m2.locator("[data-action='open-get-help']")).toHaveCount(1);
  } finally { await ctx.close(); }
});

test("the Support page: the team opens, answers and moves a request; Open hides a completed one", async ({ page }) => {
  await openSupportPage(page);
  const row = page.locator("#sup-queue-body tr").filter({ hasText: W.req.subject });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("High");
  await row.locator("[data-action='sup-team-open']").click();
  const dlg = page.locator("#support-team-overlay");
  await expect(dlg.locator(".sup-who")).toContainText(W.q.email);
  await expect(dlg.locator(".sup-msg-text").first()).toHaveText("The board stopped.\nSecond line.");
  await page.locator("#sup-answer").fill(`We are on it ${T}`);
  await dlg.getByRole("button", { name: "Send answer" }).click();
  await expect(dlg.locator(".sup-msg.is-team .sup-msg-text")).toHaveText(`We are on it ${T}`);
  await page.locator("#sup-status").selectOption("completed");
  await dlg.getByRole("button", { name: "Set status" }).click();
  await expect(dlg.locator(".sup-facts")).toContainText("Completed");
  expect(ro(db => db.prepare("SELECT status FROM support_requests WHERE id=?").get(W.req.id).status)).toBe("completed");
  await page.keyboard.press("Escape");
  await expect(row, "Open requests hides it").toHaveCount(0);
  await page.locator("#sup-filter").selectOption("all");
  await expect(row, "All requests shows it").toHaveCount(1);
});

test("an event admin has no Support page", async ({ page }) => {
  await loginViaApi(page, W.ea.email);
  await page.goto("/");
  await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
  await expect(page.locator("button.admin-nav-item[data-tab-id='admin-competitions-tab']"), "CONTROL: the sidebar is built").toBeVisible();
  await expect(page.locator("button.admin-nav-item[data-tab-id='admin-support-tab']")).toBeHidden();
});

test("email mode: New request offers a ready-made email and raises nothing", async ({ page, browser }) => {
  try {
    await adminLogin(page);
    await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
    await page.locator("[data-action='admin-tab'][data-tab-id='admin-settings-tab']").first().click();
    await openSettingsSection(page, "support");
    await page.locator("input[name='sup-channel-mode'][value='email']").check();
    await page.locator("#sup-channel-email").fill(`help-${T}@acme.com`);
    await page.locator("[data-action='sup-channel-save']").click();
    await expect(page.locator("#support-channel-body .settings-hint")).toContainText("Chosen here.");
    const stored = ro(db => JSON.parse(db.prepare("SELECT value FROM settings WHERE key='support_channel'").get().value));
    expect(stored).toEqual({ mode: "email", email: `help-${T}@acme.com`.toLowerCase() });

    const ctx = await browser.newContext({ baseURL: BASE });
    const p2 = await ctx.newPage();
    try {
      await participantPage(p2, W.q.email);
      const before = ro(db => db.prepare("SELECT COUNT(*) n FROM support_requests").get().n);
      await pressAccountMenuItem(p2, "open-get-help");
      const dlg = p2.locator("#support-overlay");
      await expect(dlg.locator(".ws-dialog-lede")).toContainText(`help-${T}@acme.com`.toLowerCase());
      await dlg.getByRole("button", { name: "New request" }).click();
      const href = await dlg.getByRole("link", { name: "Write the email" }).getAttribute("href");
      expect(href.startsWith(`mailto:${encodeURIComponent(`help-${T}@acme.com`.toLowerCase())}?subject=`)).toBe(true);
      expect(ro(db => db.prepare("SELECT COUNT(*) n FROM support_requests").get().n)).toBe(before);
    } finally { await ctx.close(); }
  } finally {
    const s = await apiLogin("superadmin");
    const r = await call(s.api, s.csrf, "PUT", "/api/admin/support-channel", { mode: "portal", email: "" });
    expect(r.status).toBe(200);
    await s.api.dispose();
  }
});

test("a link from a support email opens the request", async ({ page }) => {
  await loginViaApi(page, W.q.email);
  await page.goto(`/?help=${encodeURIComponent(W.req.id)}`);
  const dlg = page.locator("#support-overlay");
  await expect(dlg.locator(".sup-facts")).toContainText(W.req.id, { timeout: 15000 });
  await expect(dlg.locator(".modal-title")).toHaveText(W.req.subject);
  expect(await page.evaluate(() => location.search), "the address no longer carries it").toBe("");
});

test("nothing scrolls sideways at 390 px: Get help and the Support page", async ({ browser }) => {
  for (const which of ["participant", "team"]) {
    const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    const page = await ctx.newPage();
    try {
      if (which === "participant") {
        await participantPage(page, W.q.email);
        await pressAccountMenuItem(page, "open-get-help");
        await page.locator("#support-overlay .sup-row").first().click();
        await expect(page.locator("#support-overlay .sup-conv")).toBeVisible();
      } else {
        await adminLogin(page);
        await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
        await page.locator("#admin-mobile-menu-btn").click();
        await page.locator("button.admin-nav-item[data-tab-id='admin-support-tab']").click();
        await page.locator("#sup-filter").selectOption("all");
        await expect(page.locator("#sup-queue-body .sup-open").first()).toBeVisible();
      }
      const g = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, vw: window.innerWidth }));
      expect(g.sw, `${which}: no sideways scroll`).toBeLessThanOrEqual(g.vw);
    } finally { await ctx.close(); }
  }
});

const COMBOS = Object.keys(looks).flatMap((id) => ["light", "dark"].map((mode) => ({ id, mode })));
test("Get help, the Support page and Settings → Get help are axe-clean in every look, by day and night", async ({ browser }) => {
  test.setTimeout(180_000);
  const out = [];
  for (const c of COMBOS) {
    const mk = async () => {
      const ctx = await browser.newContext({ baseURL: BASE, viewport: { width: 1440, height: 900 }, colorScheme: c.mode, reducedMotion: "reduce" });
      await ctx.addInitScript(([l, t]) => { try { localStorage.setItem("hck-look", l); localStorage.setItem("hck-theme", t); } catch (_) { /* no storage */ } }, [c.id, c.mode]);
      return ctx;
    };
    const scan = async (page, sel, what) => {
      const got = await page.evaluate(() => [document.documentElement.dataset.look, document.documentElement.dataset.theme]);
      expect(got, "PRECONDITION: the page wears this look and mode").toEqual([c.id, c.mode]);
      await settleFiniteAnimations(page);
      const r = await new AxeBuilder({ page }).include(sel).withTags(["wcag2a", "wcag2aa"]).analyze();
      for (const v of r.violations.filter((x) => AXE_GATED_IMPACTS.has(x.impact))) out.push(`${what} ${c.id}/${c.mode}: ${v.id} — ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`);
    };
    let ctx = await mk();
    try {
      const page = await ctx.newPage();
      await participantPage(page, W.q.email);
      await pressAccountMenuItem(page, "open-get-help");
      await expect(page.locator("#support-overlay .sup-row").first()).toBeVisible();
      await scan(page, "#support-overlay", "list");
      await page.locator("#support-overlay .sup-row").first().click();
      await expect(page.locator("#support-overlay .sup-conv")).toBeVisible();
      await scan(page, "#support-overlay", "request");
      await page.locator("#support-overlay [data-sup='list']").click();
      await page.locator("#support-overlay [data-sup='new']").click();
      await expect(page.locator("#sup-subject")).toBeVisible();
      await scan(page, "#support-overlay", "new request");
    } finally { await ctx.close(); }
    ctx = await mk();
    try {
      const page = await ctx.newPage();
      await openSupportPage(page);
      await page.locator("#sup-filter").selectOption("all");
      await expect(page.locator("#sup-queue-body .sup-open").first()).toBeVisible();
      await scan(page, "#admin-support-tab", "page");
      await page.locator("#sup-queue-body .sup-open").first().click();
      await expect(page.locator("#support-team-overlay .sup-conv")).toBeVisible();
      await scan(page, "#support-team-overlay", "team dialog");
      await page.keyboard.press("Escape");
      await page.locator("[data-action='admin-tab'][data-tab-id='admin-settings-tab']").first().click();
      await openSettingsSection(page, "support");
      await expect(page.locator("#support-channel-body .sup-channel")).toBeVisible();
      await scan(page, "#support-channel-card", "settings");
    } finally { await ctx.close(); }
  }
  expect(out).toEqual([]);
});
