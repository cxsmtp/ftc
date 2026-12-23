// @ts-check
//
// SETTINGS → UPDATE & RECOVERY (lib/recovery.js, routes/admin-misc.js,
// features/settings-admin.js loadRecoveryCard). Locked here:
//   • who would start the server again (restartSupervisor): RESTART_SUPPORTED
//     first (1 or 0, whatever is found), then a container's marker file, then
//     systemd's INVOCATION_ID, else nothing: the restart is not offered;
//   • the report's text: every fact in its words, a control character never
//     makes a line of its own, unknown reads "unknown";
//   • the routes: the recovery read for every Settings reader, Restart and the
//     report for a superadmin only (ops.recovery, not grantable), an event admin
//     refused; Restart asks for {confirm:"restart"} and refuses where nothing
//     would start the server again (the shared test server pins RESTART_SUPPORTED=0);
//   • the report holds no personal data: a planted account's name and address are
//     nowhere in it, while the counts include it; the download is recorded;
//   • a real restart, on a spawned server: answered 202, recorded, and the
//     process exits 0 for its supervisor to start it again;
//   • the section, by value, at 1440 and 390: the superadmin's Download report
//     saves the report, an administrator reads who may act.
const { test, expect, guardFixedPortSpec, request } = require("./isolated-test");
const { BASE, PORT_BASE, PARTICIPANT_PASS, apiLogin, TEST_DB_PATH } = require("./helpers");
const { H, makeParticipant, makeCompetition, grantEventAdmin } = require("./event-admin-helpers");
const R = require("../lib/recovery");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

test.use({ baseURL: BASE });

// ── Pure: who restarts it, and the report's words ────────────────────────────
test("who would start the server again", () => {
  const none = () => false;
  const only = (p) => (q) => q === p;
  expect(R.restartSupervisor({}, none)).toBeNull();
  expect(R.restartSupervisor({}, only("/.dockerenv"))).toBe("container");
  expect(R.restartSupervisor({}, only("/run/.containerenv"))).toBe("container");
  expect(R.restartSupervisor({ INVOCATION_ID: "abc" }, none)).toBe("systemd");
  expect(R.restartSupervisor({ INVOCATION_ID: "  " }, none), "a blank id is no systemd").toBeNull();
  for (const v of ["1", "true", "YES", "on"]) expect(R.restartSupervisor({ RESTART_SUPPORTED: v }, none), v).toBe("setting");
  for (const v of ["0", "false", "No", "off"]) {
    expect(R.restartSupervisor({ RESTART_SUPPORTED: v, INVOCATION_ID: "x" }, only("/.dockerenv")), `${v} wins over every marker`).toBeNull();
  }
  expect(R.restartSupervisor({ RESTART_SUPPORTED: "maybe" }, only("/.dockerenv")), "an unknown word falls through").toBe("container");
  expect(R.restartSupervisor({}, () => { throw new Error("EACCES"); }), "an unreadable marker is no marker").toBeNull();
});

test("the shared test server never offers Restart, whatever the runner is", () => {
  // A CI container writes /.dockerenv: without this pin the shared server would
  // offer Restart, and one press would stop every spec on the worker.
  const env = require("./server-env").serverEnv(0);
  expect(env.RESTART_SUPPORTED).toBe("0");
  expect(R.restartSupervisor(env, () => true), "the pin wins over every marker").toBeNull();
});

test("the report says each fact in its words, and nothing can fake a line", () => {
  const t = R.buildTroubleshootingReport({
    now: "2026-12-12T10:00:00.000Z", version: "9.7.0", build: { commit: "abc1234", built_at: null, channel: "stable" },
    node: "v26.0.0", started_at: "2026-12-12T09:00:00.000Z", uptime_seconds: 3600, restart_supervisor: "container",
    health: { integrity: true, schema: false, maintenance: false },
    mail: { configured: true, healthy: false, checked_at: null },
    disk: { data_free_gib: 12.5, uploads_free_gib: null }, database_size_mib: 3.2,
    backups: { visible: true, count: 4, newest_at: "2026-12-12T02:00:00Z", newest_complete: false }, retention_days: 730,
    counts: { accounts: 10, admins: 2, events_live: 1, events_upcoming: 0, events_ended: 3 },
    settings: { approval: false, platform_look: "ambient, light" },
    watchdog: { last_run_at: "2026-12-12T09:55:00Z", paused: null, checks: [{ check: "mail", name: "Outgoing email", state: "attention", problem: "Bad\nline", since: "x" }] },
    watchdog_events: [{ at: "2026-12-12T09:50:00Z", type: "watchdog_problem", check: "mail", code: "smtp_failed" }],
    server_errors_15min: 0,
  });
  const lines = t.split("\n");
  for (const want of [
    "Version: 9.7.0", "Build commit: abc1234", "Built at: unknown", "Release channel: stable",
    "Restart from Settings: available (container)", "Database check at start-up: passed", "Database tables: INCOMPLETE",
    "Email: relay NOT ANSWERING", "Data volume free: 12.5 GiB", "Uploads volume free: unknown",
    "Newest backup: 2026-12-12T02:00:00Z (NOT FINISHED)", "Accounts: 10 (of which admin roles: 2)",
    "Events: 1 live, 0 upcoming, 3 ended", "Account approval required: no",
    "Server errors (5xx) in the last 15 minutes: 0",
  ]) expect(lines, want).toContain(want);
  expect(lines).toContain("Outgoing email: attention — Bad line since x");
  expect(lines.some((l) => l.includes("watchdog_problem") && l.includes("smtp_failed"))).toBe(true);
  expect(lines, "a problem's line break never makes a line").not.toContain("line since x");
  // Control: email off reads as off, a hidden backups folder as not visible.
  const off = R.buildTroubleshootingReport({ mail: { configured: false }, backups: { visible: false, reason: "unset" } });
  expect(off).toContain("Email: off (no mail server set)");
  expect(off).toContain("Backups: not visible to the app (unset)");
  expect(off).toContain("Restart from Settings: not available");
});

// ── The routes, on the shared server ─────────────────────────────────────────
const U = {};
const PLANT = { first: "Zephyrine", last: `Quillfeather${Date.now()}` };
test.beforeAll(async () => {
  test.setTimeout(180_000);
  const { api: sa, csrf } = await apiLogin("superadmin");
  try {
    U.admin = await makeParticipant(sa, csrf, "recadmin");
    const a = await sa.patch(`/api/admin/users/${U.admin.id}/role`, { headers: H(csrf), data: { role: "admin" } });
    expect(a.ok(), `admin role: ${await a.text()}`).toBeTruthy();
    U.ea = await makeParticipant(sa, csrf, "recea");
    const comp = await makeCompetition(sa, csrf, "recovery-ea-event");
    await grantEventAdmin(sa, csrf, comp.id, U.ea.id);
    // The account whose details must never reach the report.
    U.plant = await makeParticipant(sa, csrf, "recplant");
    const p = await sa.put(`/api/admin/participants/${U.plant.id}`, { headers: H(csrf), data: { firstName: PLANT.first, lastName: PLANT.last } });
    expect(p.ok(), `plant: ${await p.text()}`).toBeTruthy();
    // Control: the names are stored, so their absence from the report means something.
    const Database = require("better-sqlite3");
    const db = new Database(TEST_DB_PATH, { readonly: true });
    try { expect(db.prepare("SELECT COUNT(*) c FROM users WHERE first_name=? AND last_name=?").get(PLANT.first, PLANT.last).c).toBe(1); }
    finally { db.close(); }
  } finally { await sa.dispose(); }
});

test("who may read, restart and download; a refused restart changes nothing", async () => {
  const sa = await apiLogin("superadmin");
  const ad = await apiLogin(U.admin.email, PARTICIPANT_PASS);
  const ea = await apiLogin(U.ea.email, PARTICIPANT_PASS);
  try {
    for (const [who, s] of [["superadmin", sa], ["admin", ad]]) {
      const g = await s.api.get("/api/admin/recovery");
      expect(g.status(), `${who}: ${await g.text()}`).toBe(200);
      expect(await g.json(), `${who}: the shared server never offers it`).toEqual({ restart: { supported: false, supervisor: null } });
      expect(g.headers()["cache-control"]).toBe("no-store");
    }
    const e = await ea.api.get("/api/admin/recovery");
    expect(e.status(), "an event admin is refused").toBe(403);
    for (const [who, s] of [["admin", ad], ["event admin", ea]]) {
      const r = await s.api.post("/api/admin/restart", { headers: H(s.csrf), data: { confirm: "restart" } });
      expect(r.status(), `${who} restart: ${await r.text()}`).toBe(403);
      const t = await s.api.get("/api/admin/troubleshooting-report");
      expect(t.status(), `${who} report`).toBe(403);
    }
    const no = await sa.api.post("/api/admin/restart", { headers: H(sa.csrf), data: {} });
    expect(no.status()).toBe(400);
    expect((await no.json()).code).toBe("restart_confirm_required");
    const un = await sa.api.post("/api/admin/restart", { headers: H(sa.csrf), data: { confirm: "restart" } });
    expect(un.status(), await un.text()).toBe(409);
    expect((await un.json()).code).toBe("restart_unsupported");
    // Still serving, and nothing recorded.
    expect((await sa.api.get("/healthz")).ok()).toBe(true);
    const Database = require("better-sqlite3");
    const db = new Database(TEST_DB_PATH, { readonly: true });
    try { expect(db.prepare("SELECT COUNT(*) c FROM settings_events WHERE event_type='restart_requested'").get().c).toBe(0); }
    finally { db.close(); }
  } finally { await Promise.all([sa.api.dispose(), ad.api.dispose(), ea.api.dispose()]); }
});

test("ops.recovery cannot be granted to a custom role", async () => {
  const sa = await apiLogin("superadmin");
  try {
    const r = await sa.api.post("/api/admin/roles", { headers: H(sa.csrf), data: { label: `Recovery grant ${Date.now()}`, scope_mode: "all", permissions: ["settings.view", "ops.recovery"] } });
    expect(r.status(), await r.text()).toBe(400);
    expect((await r.json()).code).toBe("role_permission_not_grantable");
  } finally { await sa.api.dispose(); }
});

test("the report holds the platform's state and no personal data, and its download is recorded", async () => {
  const sa = await apiLogin("superadmin");
  try {
    // A watchdog problem, so the report has a record to list.
    const fail = { disk: { ok: false, code: "low_space" } };
    await sa.api.post("/api/test/watchdog-tick", { headers: H(sa.csrf), data: { reset: true, resetErrors: true, override: fail, afterRepair: fail } });
    await sa.api.post("/api/test/watchdog-tick", { headers: H(sa.csrf), data: { override: fail } });
    const r = await sa.api.get("/api/admin/troubleshooting-report");
    expect(r.status(), await r.text()).toBe(200);
    expect(r.headers()["content-type"]).toMatch(/^text\/plain; charset=utf-8/);
    expect(r.headers()["content-disposition"]).toMatch(/^attachment; filename="troubleshooting-report-\d{4}-\d{2}-\d{2}\.txt"$/);
    expect(r.headers()["cache-control"]).toBe("no-store");
    const t = await r.text();
    const version = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "version.json"), "utf8")).version;
    expect(t).toContain(`Version: ${version}`);
    expect(t).toContain("Restart from Settings: not available");
    expect(t).toMatch(/^Database check at start-up: passed$/m);
    expect(t).toMatch(/^Disk space: attention — /m);
    expect(t).toMatch(/watchdog_problem\s+disk \(low_space\)/);
    const Database = require("better-sqlite3");
    const db = new Database(TEST_DB_PATH, { readonly: true });
    let accounts;
    try { accounts = db.prepare("SELECT COUNT(*) c FROM users").get().c; }
    finally { db.close(); }
    expect(t, "the counts include every account").toMatch(new RegExp(`^Accounts: ${accounts} \\(`, "m"));
    // No personal data: the planted account is counted, never named.
    for (const secret of [PLANT.first, PLANT.last, U.plant.email, U.admin.email, "@"]) expect(t, secret).not.toContain(secret);
    // Recorded as an export, with the request's context.
    const db2 = new Database(TEST_DB_PATH, { readonly: true });
    try {
      const row = db2.prepare("SELECT details FROM orphan_events WHERE event_type='data_exported' AND scope_id='troubleshooting-report' ORDER BY changed_at DESC LIMIT 1").get();
      expect(row, "data_exported recorded").toBeTruthy();
      const d = JSON.parse(row.details);
      expect(d.export_type).toBe("troubleshooting-report");
      expect(d.ip).toBeTruthy();
    } finally { db2.close(); }
    await sa.api.post("/api/test/watchdog-tick", { headers: H(sa.csrf), data: { reset: true, resetErrors: true } });
  } finally { await sa.api.dispose(); }
});

// ── The section, by value ────────────────────────────────────────────────────
async function openRecovery(page, who) {
  const { loginViaApi, openSettingsSection, clickTab } = require("./ui-admin-helpers");
  if (who === "superadmin") await loginViaApi(page, "superadmin");
  else await loginViaApi(page, who, PARTICIPANT_PASS);
  await page.goto("/");
  await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
  await clickTab(page, "settings");
  await page.locator("#admin-settings-tab").waitFor({ state: "visible", timeout: 15000 });
  await openSettingsSection(page, "recovery");
  const body = page.locator("#recovery-body");
  await expect(body.locator("h4", { hasText: /^Actions$/ })).toBeVisible({ timeout: 15000 });
  return body;
}
const fact = (page, body, label) => body.locator(".settings-facts-list > div").filter({ has: page.locator("dt", { hasText: new RegExp(`^${label}$`) }) }).locator("dd");

test("a superadmin downloads the report; the restart says why it is not offered here", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const body = await openRecovery(page, "superadmin");
  await expect(fact(page, body, "Restart")).toContainText("Not available from here: nothing is known to start this server again.");
  await expect(body.locator("[data-action='recovery-restart']"), "no Restart button where nothing restarts it").toHaveCount(0);
  await expect(body.locator("ol.settings-steps > li")).toHaveCount(4);
  const [dl] = await Promise.all([page.waitForEvent("download"), body.locator("[data-action='recovery-report']").click()]);
  expect(dl.suggestedFilename()).toMatch(/^troubleshooting-report-\d{4}-\d{2}-\d{2}\.txt$/);
  const text = fs.readFileSync(await dl.path(), "utf8");
  expect(text).toMatch(/^TROUBLESHOOTING REPORT$/m);
  expect(text).not.toContain(PLANT.last);
  // Geometry: the section stays inside the window, no sideways scroll.
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(over).toBeLessThanOrEqual(0);
});

test("an administrator reads who may act, at phone width too", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const body = await openRecovery(page, U.admin.email);
  await expect(fact(page, body, "Troubleshooting report")).toHaveText("Only a superadmin can download it.");
  await expect(body.locator("[data-action='recovery-report']")).toHaveCount(0);
  await expect(fact(page, body, "How updates arrive")).not.toBeEmpty();
  const over = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(over, "no sideways scroll at 390").toBeLessThanOrEqual(0);
});

// ── A real restart, on a spawned server ─────────────────────────────────────
// The test plays the supervisor: once the process has exited it starts it again
// on the same data, as Podman's Restart=always would.
test.describe("a real restart", () => {
  const PORT = PORT_BASE + 105;
  const SBASE = `http://127.0.0.1:${PORT}`;
  let child = null, closed = null, dataDir, uploadsDir, out = "";
  test.beforeEach(() => { guardFixedPortSpec(); });
  test.beforeAll(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "restart-"));
    uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "restart-up-"));
  });
  test.afterAll(async () => {
    if (child) { try { child.kill("SIGKILL"); } catch (_) { /* gone */ } await closed; }
    for (const d of [dataDir, uploadsDir]) if (d) fs.rmSync(d, { recursive: true, force: true });
  });
  async function boot() {
    out = "";
    const spawnedAt = Date.now();
    const c = spawn(process.execPath, ["server.js"], {
      cwd: path.resolve(__dirname, ".."),
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: "test",
        PORT: String(PORT), DATA_DIR: dataDir, UPLOADS_DIR: uploadsDir, BASE_URL: SBASE,
        SUPERADMIN_PASSWORD_QUIET: "1", RATE_LIMIT_DISABLED: "1", LOG_CONSOLE_MIRROR: "1",
        RESTART_SUPPORTED: "1", NODE_OPTIONS: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = c;
    c.stdout.on("data", (d) => { out += d; });
    c.stderr.on("data", (d) => { out += d; });
    closed = new Promise((resolve) => c.once("close", (code, signal) => { if (child === c) child = null; resolve({ code, signal }); }));
    const { readySpawnedServer } = require("./spawned-server");
    await readySpawnedServer({ base: SBASE, child: c, dataDir, spawnedAt, output: () => out });
    return fs.readFileSync(path.join(dataDir, ".superadmin-password"), "utf8").trim();
  }
  const exited = () => Promise.race([closed, new Promise((res) => setTimeout(() => res("timeout"), 30_000))]);

  test("answered, recorded, then the process exits 0 for its supervisor", async () => {
    test.setTimeout(90_000);
    const pass = await boot();
    const api = await request.newContext({ baseURL: SBASE });
    try {
      const csrf = (await (await api.get("/api/csrf-token")).json()).csrfToken;
      const li = await api.post("/api/login", { headers: H(csrf), data: { username: "superadmin", password: pass } });
      expect(li.ok(), await li.text()).toBeTruthy();
      const c2 = (await (await api.get("/api/csrf-token")).json()).csrfToken;
      const g = await api.get("/api/admin/recovery");
      expect(await g.json()).toEqual({ restart: { supported: true, supervisor: "setting" } });
      const r = await api.post("/api/admin/restart", { headers: H(c2), data: { confirm: "restart" } });
      expect(r.status(), await r.text()).toBe(202);
      const b = await r.json();
      expect(b.ok).toBe(true);
      expect(b.supervisor).toBe("setting");
    } finally { await api.dispose(); }
    expect(await exited(), `the process ended by itself. Log:\n${out.slice(-1500)}`).toEqual({ code: 0, signal: null });
    expect(out).toContain("restart received");
    const Database = require("better-sqlite3");
    const db = new Database(path.join(dataDir, "hackathon.db"), { readonly: true });
    try {
      const rows = db.prepare("SELECT changed_by, details FROM settings_events WHERE event_type='restart_requested'").all();
      expect(rows.length, "recorded once, before it stopped").toBe(1);
      expect(rows[0].changed_by).toBe("superadmin");
      const d = JSON.parse(rows[0].details);
      expect(d.supervisor).toBe("setting");
      expect(d.ip).toBeTruthy();
    } finally { db.close(); }
  });

  test("the Restart button: confirmed, the page waits for the server to come back, then reloads signed out", async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const pass = await boot();
    const csrf = (await (await page.request.get(`${SBASE}/api/csrf-token`)).json()).csrfToken;
    const li = await page.request.post(`${SBASE}/api/login`, { headers: H(csrf), data: { username: "superadmin", password: pass } });
    expect(li.ok(), await li.text()).toBeTruthy();
    await page.goto(SBASE + "/");
    await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
    const { clickTab, openSettingsSection } = require("./ui-admin-helpers");
    await clickTab(page, "settings");
    await openSettingsSection(page, "recovery");
    const body = page.locator("#recovery-body");
    const btn = body.locator("[data-action='recovery-restart']");
    await expect(btn).toHaveText("Restart the server", { timeout: 15000 });
    // Cancel changes nothing.
    await btn.click();
    await expect(page.locator("#modal-title")).toHaveText("Restart the server?");
    await page.locator("#modal-cancel-btn").click();
    await expect(btn).toBeVisible();
    expect(child, "still running after Cancel").not.toBeNull();
    // Confirmed: the page says it is restarting while the server is down.
    await btn.click();
    await page.locator("#modal-confirm-btn").click();
    await expect(body).toContainText("Restarting the server", { timeout: 10000 });
    expect(await exited()).toEqual({ code: 0, signal: null });
    await expect(body, "waiting, not failed, while the server is down").toContainText("Restarting the server");
    // The supervisor starts it again; the page reloads into the sign-in screen
    // (a new session secret: everyone signs in again).
    await boot();
    await expect(page.locator("#login-page")).toBeVisible({ timeout: 30000 });
    await expect(page.locator("#admin-page")).toBeHidden();
  });
});
