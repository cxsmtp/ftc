// @ts-check
//
// The self-healing watchdog (lib/watchdog.js). Locked here:
//   • the engine: a check failing once is watched, twice in a row needs attention
//     (one mail, one `watchdog_problem`), and passing again is "working again";
//     a repair is tried ONCE per problem, and a repair that clears it is "fixed
//     itself" (mailed at most once per check every 6 hours, recorded each time);
//     a new problem gets its own repair; a skipped check closes an open problem;
//     maintenance pauses every check; the state survives a restart (load/save);
//   • the real checks (buildChecks), each against its own inputs;
//   • the running server: a real 5xx burst trips the errors check, a stuck
//     certificate job is repaired by running the dispatcher, the audit records
//     each step, and Settings → About & health shows the watchdog by value.
const { test, expect } = require("./isolated-test");
const { BASE, apiLogin, TEST_DB_PATH } = require("./helpers");
const { H, makeCompetition } = require("./event-admin-helpers");
const W = require("../lib/watchdog");

test.use({ baseURL: BASE });

// ── The engine, in process ──────────────────────────────────────────────────
function harness({ results = {}, repairs = {}, paused = null, loaded = null, clock } = {}) {
  const t = clock || { ms: Date.parse("2026-12-12T10:00:00Z") };
  const notes = [], records = [], saves = [];
  const repairCalls = {};
  const checks = {};
  for (const c of W.CHECKS) checks[c] = async () => (typeof results[c] === "function" ? results[c]() : (results[c] || { ok: true }));
  const rep = {};
  for (const [c, fn] of Object.entries(repairs)) rep[c] = async (code) => { repairCalls[c] = (repairCalls[c] || 0) + 1; return fn(code); };
  const wd = W.createWatchdog({
    checks, repairs: rep,
    notify: (kind, check, code, info) => notes.push({ kind, check, code, info }),
    record: (type, d) => records.push({ type, ...d }),
    now: () => new Date(t.ms),
    load: () => loaded, save: (s) => saves.push(s),
    paused: () => paused,
  });
  return { wd, notes, records, saves, repairCalls, results, t };
}
const st = (status, check) => status.checks.find((c) => c.check === check);

test.describe("the engine", () => {
  test("once is watched, twice needs attention (one mail), passing again is working again", async () => {
    const h = harness({ results: { errors: { ok: false, code: "error_rate" } } });
    let s = await h.wd.tick();
    expect(st(s, "errors").state).toBe("watching");
    expect(h.notes, "nothing mailed after one failure").toEqual([]);
    s = await h.wd.tick();
    expect(st(s, "errors").state).toBe("attention");
    expect(st(s, "errors").problem).toBe(W.describe("errors", "error_rate").problem);
    expect(h.notes.map((n) => n.kind)).toEqual(["attention"]);
    expect(h.records.map((r) => r.type)).toEqual(["watchdog_problem"]);
    await h.wd.tick();
    expect(h.notes.length, "still failing: no second mail").toBe(1);
    h.results.errors = { ok: true };
    s = await h.wd.tick();
    expect(st(s, "errors").state).toBe("ok");
    expect(h.notes.map((n) => n.kind)).toEqual(["attention", "recovered"]);
    expect(h.records.map((r) => r.type)).toEqual(["watchdog_problem", "watchdog_recovered"]);
    // Control: the other checks never moved.
    for (const c of ["database", "mail", "disk", "queues"]) expect(st(s, c).state).toBe("ok");
  });

  test("a repair that works is 'fixed itself': recorded each time, mailed once per 6 hours", async () => {
    let healthy = false;
    const h = harness({ results: { mail: () => (healthy ? { ok: true } : { ok: false, code: "smtp_failed" }) },
      repairs: { mail: () => { healthy = true; } } });
    let s = await h.wd.tick();
    expect(st(s, "mail").state).toBe("ok");
    expect(st(s, "mail").repaired_at).toBeTruthy();
    expect(h.repairCalls.mail).toBe(1);
    expect(h.notes.map((n) => n.kind)).toEqual(["fixed"]);
    // It breaks again an hour later and is fixed again: recorded, not mailed.
    healthy = false; h.t.ms += 60 * 60_000;
    await h.wd.tick();
    expect(h.repairCalls.mail).toBe(2);
    expect(h.records.filter((r) => r.type === "watchdog_repaired").length).toBe(2);
    expect(h.notes.length, "the second fix inside 6 hours is not mailed").toBe(1);
    // Past the gap it is mailed again.
    healthy = false; h.t.ms += W.FIXED_MAIL_GAP_MS;
    await h.wd.tick();
    expect(h.notes.map((n) => n.kind)).toEqual(["fixed", "fixed"]);
  });

  test("a repair is tried once per problem, and a new problem gets its own", async () => {
    const h = harness({ results: { disk: { ok: false, code: "low_space" } }, repairs: { disk: () => {} } });
    await h.wd.tick();
    await h.wd.tick();
    await h.wd.tick();
    expect(h.repairCalls.disk, "once for the same problem").toBe(1);
    expect(h.notes.map((n) => n.kind)).toEqual(["attention"]);
    h.results.disk = { ok: false, code: "check_failed" };
    const s = await h.wd.tick();
    expect(h.repairCalls.disk, "a new problem is repaired again").toBe(2);
    expect(st(s, "disk").state, "and counted afresh").toBe("watching");
  });

  test("a check that throws is a failure, not a crash; a skip closes an open problem", async () => {
    const h = harness({ results: { queues: () => { throw new Error("boom"); } } });
    await h.wd.tick();
    let s = await h.wd.tick();
    expect(st(s, "queues").state).toBe("attention");
    expect(st(s, "queues").problem).toBe(W.describe("queues", "check_failed").problem);
    h.results.queues = { skip: "mail_off" };
    s = await h.wd.tick();
    expect(st(s, "queues").state).toBe("skipped");
    expect(st(s, "queues").skipped).toBe("mail_off");
    expect(h.notes.map((n) => n.kind)).toEqual(["attention", "recovered"]);
  });

  test("maintenance pauses every check", async () => {
    let ran = 0;
    const h = harness({ results: { database: () => { ran++; return { ok: false, code: "write_failed" }; } }, paused: "maintenance" });
    const s = await h.wd.tick();
    expect(s.paused).toBe("maintenance");
    expect(ran).toBe(0);
    expect(h.notes).toEqual([]);
  });

  test("the state survives a restart: an alerted problem is not mailed again, and still gets 'working again'", async () => {
    const h1 = harness({ results: { errors: { ok: false, code: "error_rate" } } });
    await h1.wd.tick(); await h1.wd.tick();
    const saved = h1.saves[h1.saves.length - 1];
    const h2 = harness({ results: { errors: { ok: false, code: "error_rate" } }, loaded: saved });
    await h2.wd.tick();
    expect(h2.notes, "already mailed before the restart").toEqual([]);
    h2.results.errors = { ok: true };
    await h2.wd.tick();
    expect(h2.notes.map((n) => n.kind)).toEqual(["recovered"]);
    // Control: a damaged stored state starts over rather than failing.
    const h3 = harness({ loaded: { checks: "nonsense" } });
    const s = await h3.wd.tick();
    expect(s.checks.every((c) => c.state === "ok")).toBe(true);
  });
});

// ── The real checks ─────────────────────────────────────────────────────────
test.describe("the checks", () => {
  const base = (over = {}) => ({
    instanceHealth: () => ({ integrity: true, schema: true }),
    writeHeartbeat: () => {}, mailConfigured: () => true, smtpHealthy: () => null,
    dirs: () => ["/a", "/b"], freeBytes: () => 10 * W.DISK_FLOOR_BYTES,
    now: () => new Date("2026-12-12T10:00:00Z"), oldestOverdueBefore: () => false, ...over,
  });
  test("each check reads its own input", async () => {
    expect(await W.buildChecks(base()).database()).toEqual({ ok: true });
    expect(await W.buildChecks(base({ instanceHealth: () => ({ integrity: false, schema: true }) })).database()).toEqual({ ok: false, code: "boot_check_failed" });
    expect(await W.buildChecks(base({ writeHeartbeat: () => { throw new Error("SQLITE_FULL"); } })).database()).toEqual({ ok: false, code: "write_failed" });

    expect(await W.buildChecks(base()).mail()).toEqual({ ok: true });
    expect(await W.buildChecks(base({ smtpHealthy: () => false })).mail()).toEqual({ ok: false, code: "smtp_failed" });
    expect(await W.buildChecks(base({ mailConfigured: () => false, smtpHealthy: () => false })).mail()).toEqual({ skip: "mail_off" });

    expect(await W.buildChecks(base({ freeBytes: (d) => (d === "/b" ? W.DISK_FLOOR_BYTES - 1 : 1e12) })).disk()).toEqual({ ok: false, code: "low_space" });
    expect(await W.buildChecks(base({ freeBytes: () => W.DISK_FLOOR_BYTES })).disk(), "exactly the floor is enough").toEqual({ ok: true });
    expect(await W.buildChecks(base({ freeBytes: () => null })).disk(), "an unreadable volume is not a failure").toEqual({ ok: true });

    let asked;
    expect(await W.buildChecks(base({ oldestOverdueBefore: (iso) => { asked = iso; return true; } })).queues()).toEqual({ ok: false, code: "stuck" });
    expect(asked, "stuck means over an hour overdue").toBe("2026-12-12T09:00:00.000Z");
    expect(await W.buildChecks(base({ mailConfigured: () => false, oldestOverdueBefore: () => true })).queues()).toEqual({ skip: "mail_off" });
    expect(await W.buildChecks(base({ instanceHealth: () => ({ integrity: true, schema: false }), oldestOverdueBefore: () => true })).queues()).toEqual({ skip: "held" });
  });
  test("the error rate counts 5xx answers in the last 15 minutes", async () => {
    W._resetServerErrors();
    const t0 = Date.parse("2026-12-12T10:00:00Z");
    for (let i = 0; i < W.ERROR_LIMIT - 1; i++) W.noteServerError(t0);
    const c = (ms) => W.buildChecks({ now: () => new Date(ms) }).errors();
    expect(await c(t0), "one under the limit").toEqual({ ok: true });
    W.noteServerError(t0);
    expect(await c(t0)).toEqual({ ok: false, code: "error_rate" });
    expect(await c(t0 + W.ERROR_WINDOW_MS + 1), "they age out").toEqual({ ok: true });
    W._resetServerErrors();
  });
});

// ── The running server ──────────────────────────────────────────────────────
let fx;
test.beforeAll(async () => {
  const { api, csrf } = await apiLogin("superadmin");
  fx = { api, csrf };
});
test.afterAll(async () => { if (fx) await fx.api.dispose(); });
const tick = async (data) => {
  const r = await fx.api.post("/api/test/watchdog-tick", { headers: H(fx.csrf), data });
  expect(r.ok(), await r.text()).toBeTruthy();
  return r.json();
};
const auditRows = (type) => {
  const Database = require("better-sqlite3");
  const db = new Database(TEST_DB_PATH, { readonly: true });
  try { return db.prepare("SELECT details FROM orphan_events WHERE event_type=? AND scope='system' ORDER BY changed_at").all(type).map((r) => JSON.parse(r.details)); }
  finally { db.close(); }
};

test("a healthy server passes every check, and its heartbeat is written", async () => {
  const s = await tick({ reset: true, resetErrors: true });
  expect(s.paused).toBeNull();
  expect(s.last_run_at).toBeTruthy();
  for (const c of s.checks) expect(["ok", "skipped"], `${c.check}: ${JSON.stringify(c)}`).toContain(c.state);
  expect(st(s, "database").state).toBe("ok");
  const Database = require("better-sqlite3");
  const db = new Database(TEST_DB_PATH, { readonly: true });
  try {
    const hb = db.prepare("SELECT value FROM settings WHERE key='watchdog_heartbeat_at'").get();
    // Written by this tick's database check: at or just after the tick began.
    const lag = Date.parse(hb && hb.value) - Date.parse(s.last_run_at);
    expect(lag >= 0 && lag < 10_000, `heartbeat ${hb && hb.value} vs tick ${s.last_run_at}`).toBe(true);
  } finally { db.close(); }
});

test("a real burst of 5xx answers trips the errors check, and the audit records it", async () => {
  await tick({ reset: true, resetErrors: true });
  for (let i = 0; i < W.ERROR_LIMIT; i++) {
    const r = await fx.api.post("/api/test/throw", { headers: H(fx.csrf), data: { mode: "sync" } });
    expect(r.status()).toBe(500);
  }
  let s = await tick({});
  expect(st(s, "errors").state).toBe("watching");
  s = await tick({});
  expect(st(s, "errors").state).toBe("attention");
  expect(auditRows("watchdog_problem").some((d) => d.check === "errors" && d.code === "error_rate")).toBe(true);
  // Cleared, it is working again.
  s = await tick({ resetErrors: true });
  expect(st(s, "errors").state).toBe("ok");
  expect(auditRows("watchdog_recovered").some((d) => d.check === "errors")).toBe(true);
});

test("a stuck certificate job is repaired by running the dispatcher", async () => {
  await tick({ reset: true, resetErrors: true });
  const comp = await makeCompetition(fx.api, fx.csrf, "wd-stuck");
  const Database = require("better-sqlite3");
  const db = new Database(TEST_DB_PATH);
  const due = new Date(Date.now() - 2 * W.QUEUE_STUCK_MS).toISOString();
  try {
    db.prepare("INSERT INTO certificate_dispatch_jobs (competition_id, user_id, reason, due_at, enqueued_at, passes) VALUES (?, '', 'ended', ?, ?, 0)")
      .run(comp.id, due, due);
  } finally { db.close(); }
  const s = await tick({});
  // The event is live, so the dispatcher drops the job: the queue moves.
  expect(st(s, "queues").state).toBe("ok");
  expect(st(s, "queues").repaired_at).toBeTruthy();
  expect(auditRows("watchdog_repaired").some((d) => d.check === "queues" && d.code === "stuck")).toBe(true);
  const db2 = new Database(TEST_DB_PATH, { readonly: true });
  try { expect(db2.prepare("SELECT COUNT(*) c FROM certificate_dispatch_jobs WHERE competition_id=?").get(comp.id).c).toBe(0); }
  finally { db2.close(); }
});

test("Settings → About & health shows the watchdog's state in words", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const { loginViaApi, openSettingsSection } = require("./ui-admin-helpers");
  // The built-in superadmin has one session: this page's sign-in ends fx.api's,
  // so the ticks below go through the page's own session.
  await loginViaApi(page, "superadmin");
  const csrf = (await (await page.request.get("/api/csrf-token")).json()).csrfToken;
  const ptick = async (data) => {
    const r = await page.request.post("/api/test/watchdog-tick", { headers: H(csrf), data });
    expect(r.ok(), await r.text()).toBeTruthy();
    return r.json();
  };
  const fail = { disk: { ok: false, code: "low_space" } };
  await ptick({ reset: true, resetErrors: true, override: fail, afterRepair: fail });
  const s = await ptick({ override: fail });
  expect(st(s, "disk").state).toBe("attention");
  const d = await (await page.request.get("/api/admin/system-health")).json();
  expect(st(d.watchdog, "disk").advice).toBe(W.describe("disk", "low_space").advice);
  await page.goto("/");
  await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
  await page.locator("[data-action='admin-tab'][data-tab-id='admin-settings-tab']").first().click();
  await page.locator("#admin-settings-tab").waitFor({ state: "visible", timeout: 15000 });
  await openSettingsSection(page, "health");
  const body = page.locator("#system-health-body");
  await expect(body.locator("h4", { hasText: /^Watchdog$/ })).toBeVisible({ timeout: 15000 });
  const fact = (label) => body.locator(".settings-facts-list > div").filter({ has: page.locator("dt", { hasText: new RegExp(`^${label}$`) }) }).locator("dd");
  const dsk = W.describe("disk", "low_space");
  await expect(fact("Disk space")).toHaveText(`Needs attention ${dsk.problem} What to do: ${dsk.advice}`);
  await expect(fact("Disk space").locator(".wd-chip.red")).toHaveText("Needs attention");
  await expect(fact("Database"), "control: a passing check reads OK").toHaveText("OK");
  await expect(fact("Database").locator(".wd-chip.green")).toBeVisible();
  await ptick({ reset: true, resetErrors: true });
});
