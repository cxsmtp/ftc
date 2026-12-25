"use strict";

// THE WATCHDOG'S OWN SUPPORT CASES (lib/support-watchdog.js, the engine's
// openCase / resolveCase in lib/watchdog.js). Pinned here, by value:
//
//   1. The engine: a problem opens a case only at its CASE_AFTER-th failure in a
//      row (never at the "needs attention" mail's count), once per problem; a
//      new problem on the same check notes on the case it has; passing again
//      resolves the case and forgets it; a repair that clears it resolves too.
//   2. The running server: the case is a High-priority SUP case in the team's
//      queue with no requester ("The server's watchdog", `opened_by`), its first
//      message names the problem and what to do; the team is mailed; it is in
//      no person's own Get help list; the watchdog's status names it.
//   3. Passing again: a "Working again" note, and Completed when nobody touched
//      it (CONTROL: one the team moved to In progress keeps its status); the
//      next failure after that opens a NEW case.
//   4. Email mode (Settings → Get help): no case (CONTROL: the app mode opens one).
//   5. The team's answer on a case with no requester is the team's, the built-in
//      account's included (its own id is null too).
//   6. The audit: orphaned `support` events by `system`, `opened_by: "watchdog"`.
//   7. An older database (requester_id NOT NULL) is rebuilt once at start: rows,
//      messages and indexes kept, NULL allowed after.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { test, expect } = require("./isolated-test");
const { BASE, TEST_DB_PATH, apiLogin } = require("./helpers");
const { H, uniq, makeParticipant } = require("./event-admin-helpers");
const W = require("../lib/watchdog");

test.use({ baseURL: BASE });

const T = uniq("wdc").replace(/[^a-zA-Z0-9]/g, "").slice(-12);

function db(fn, { readonly = true } = {}) {
  const Database = require("better-sqlite3");
  const d = new Database(TEST_DB_PATH, readonly ? { readonly: true } : {});
  if (!readonly) d.pragma("busy_timeout = 5000");
  try { return fn(d); } finally { d.close(); }
}

// ── 1. The engine, in process ───────────────────────────────────────────────
function harness(results) {
  const opened = [], resolved = [];
  let n = 0;
  const checks = {};
  for (const c of W.CHECKS) checks[c] = async () => (results[c] || { ok: true });
  const wd = W.createWatchdog({
    checks, repairs: {}, notify: () => {}, record: () => {}, now: () => new Date("2026-12-25T10:00:00Z"),
    load: () => null, save: () => {}, paused: () => null,
    openCase: (check, code, info, existing) => { opened.push({ check, code, existing, failures: info.failures, problem: info.problem }); return existing || `SUP-${String(++n).padStart(4, "0")}`; },
    resolveCase: (id, check, code) => { resolved.push({ id, check, code }); },
  });
  return { wd, opened, resolved, results };
}
const st = (s, c) => s.checks.find((x) => x.check === c);

test.describe("the engine", () => {
  test("a case only at the CASE_AFTER-th failure in a row, once; passing again resolves it", async () => {
    expect(W.CASE_AFTER, "after the attention mail, never at it").toBeGreaterThan(W.ATTENTION_AFTER);
    const h = harness({ disk: { ok: false, code: "low_space" } });
    for (let i = 1; i < W.CASE_AFTER; i++) {
      const s = await h.wd.tick();
      expect(h.opened, `no case after ${i} failure(s)`).toEqual([]);
      expect(st(s, "disk").case_id).toBeUndefined();
    }
    let s = await h.wd.tick();
    expect(h.opened).toEqual([{ check: "disk", code: "low_space", existing: null, failures: W.CASE_AFTER, problem: W.describe("disk", "low_space").problem }]);
    expect(st(s, "disk").case_id).toBe("SUP-0001");
    await h.wd.tick(); await h.wd.tick();
    expect(h.opened.length, "still failing: no second case").toBe(1);
    // CONTROL: the other checks opened nothing.
    expect(h.opened.every((o) => o.check === "disk")).toBe(true);
    h.results.disk = { ok: true };
    s = await h.wd.tick();
    expect(h.resolved).toEqual([{ id: "SUP-0001", check: "disk", code: "low_space" }]);
    expect(st(s, "disk").case_id, "forgotten once resolved").toBeUndefined();
    // The next time it fails, a case afresh.
    h.results.disk = { ok: false, code: "low_space" };
    for (let i = 0; i < W.CASE_AFTER; i++) await h.wd.tick();
    expect(h.opened.map((o) => o.existing)).toEqual([null, null]);
  });

  test("a new problem on the same check notes on the case it has", async () => {
    const h = harness({ database: { ok: false, code: "write_failed" } });
    for (let i = 0; i < W.CASE_AFTER; i++) await h.wd.tick();
    h.results.database = { ok: false, code: "boot_check_failed" };
    for (let i = 0; i < W.CASE_AFTER - 1; i++) await h.wd.tick();
    expect(h.opened.length, "the new problem has not failed CASE_AFTER times yet").toBe(1);
    const s = await h.wd.tick();
    expect(h.opened.map((o) => [o.code, o.existing])).toEqual([["write_failed", null], ["boot_check_failed", "SUP-0001"]]);
    expect(st(s, "database").case_id).toBe("SUP-0001");
  });

  test("a skipped check after a case resolves it too", async () => {
    const h = harness({ queues: { ok: false, code: "stuck" } });
    for (let i = 0; i < W.CASE_AFTER; i++) await h.wd.tick();
    h.results.queues = { skip: "mail_off" };
    const s = await h.wd.tick();
    expect(h.resolved.map((r) => r.id)).toEqual(["SUP-0001"]);
    expect(st(s, "queues").case_id).toBeUndefined();
  });
});

// ── The running server ──────────────────────────────────────────────────────
let sa, saCsrf, admin;
async function call(api, csrf, method, url, data) {
  const r = await api.fetch(url, { method, headers: H(csrf), ...(data === undefined ? {} : { data }) });
  let body = null;
  try { body = await r.json(); } catch (_) { body = null; }
  return { status: r.status(), body };
}
test.beforeAll(async () => {
  const s = await apiLogin("superadmin");
  sa = s.api; saCsrf = s.csrf;
  const p = await makeParticipant(sa, saCsrf, `wdhelper${T}`);
  const r = await call(sa, saCsrf, "PATCH", `/api/admin/users/${p.id}/role`, { role: "admin" });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const l = await apiLogin(p.email);
  admin = { ...p, api: l.api, csrf: l.csrf };
});
test.afterAll(async () => {
  if (sa) {
    await call(sa, saCsrf, "POST", "/api/test/watchdog-tick", { reset: true, resetErrors: true });
    await call(sa, saCsrf, "PUT", "/api/admin/support-channel", { mode: "portal", email: "" });
    await sa.dispose();
  }
  if (admin) await admin.api.dispose();
});

const FAIL = { disk: { ok: false, code: "low_space" } };
const PASS = { disk: { ok: true } };
async function tick(data) {
  const r = await call(sa, saCsrf, "POST", "/api/test/watchdog-tick", data);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}
/** Fail the disk check CASE_AFTER times from a clean state; the status after. */
async function failUntilCase() {
  let s = await tick({ reset: true, resetErrors: true, override: FAIL, afterRepair: FAIL });
  for (let i = 1; i < W.CASE_AFTER; i++) s = await tick({ override: FAIL, afterRepair: FAIL });
  return s;
}
const caseRows = () => db((d) => d.prepare("SELECT id, status, priority, requester_id FROM support_requests WHERE requester_id IS NULL ORDER BY id").all());
const auditFor = (id) => db((d) => d.prepare("SELECT event_type, changed_by, details FROM orphan_events WHERE scope='support' AND scope_id=? ORDER BY changed_at, rowid").all(id))
  .map((r) => ({ type: r.event_type, by: r.changed_by, ...JSON.parse(r.details) }));

test.describe.serial("the watchdog opens a support case", () => {
  test("a High case for the team, with no requester, after CASE_AFTER failures; the team is mailed", async () => {
    const before = caseRows().length;
    const since = new Date().toISOString();
    // Fewer than CASE_AFTER: nothing yet.
    let s = await tick({ reset: true, resetErrors: true, override: FAIL, afterRepair: FAIL });
    for (let i = 2; i < W.CASE_AFTER; i++) s = await tick({ override: FAIL, afterRepair: FAIL });
    expect(caseRows().length, "no case before CASE_AFTER").toBe(before);
    expect(st(s, "disk").state, "the attention mail has gone already").toBe("attention");
    s = await tick({ override: FAIL, afterRepair: FAIL });
    const rows = caseRows();
    expect(rows.length).toBe(before + 1);
    const id = st(s, "disk").case_id;
    expect(id).toMatch(/^SUP-\d{4,}$/);
    expect(rows.at(-1)).toEqual({ id, status: "new", priority: "high", requester_id: null });

    const q = await call(admin.api, admin.csrf, "GET", "/api/admin/support");
    const row = q.body.requests.find((r) => r.id === id);
    expect(row).toMatchObject({ opened_by: "watchdog", requester_name: "The server's watchdog", priority: "high", status: "new" });
    expect(row.subject).toBe("Watchdog: Disk space needs attention");
    const one = await call(admin.api, admin.csrf, "GET", `/api/admin/support/${id}`);
    expect(one.body.request.requester).toBeNull();
    expect(one.body.request.opened_by).toBe("watchdog");
    const first = one.body.request.conversation[0];
    expect(first.name).toBe("The server's watchdog");
    expect(first.text).toContain(W.describe("disk", "low_space").problem);
    expect(first.text).toContain(`What to do: ${W.describe("disk", "low_space").advice}`);

    // In nobody's own Get help list (CONTROL: the list answers).
    const mine = await call(admin.api, admin.csrf, "GET", "/api/support");
    expect(mine.status).toBe(200);
    expect(mine.body.requests.map((r) => r.id)).not.toContain(id);

    // The team is mailed (the shared relay refuses, but the attempt is recorded).
    await expect.poll(() => db((d) => d.prepare(`SELECT details FROM user_events WHERE user_id=? AND event_type='email_sent' AND changed_at>=?`).all(admin.id, since))
      .map((r) => JSON.parse(r.details)).filter((x) => x.reason === "support_request" && String(x.subject || "").includes(`${id}:`)).length, { timeout: 15000 }).toBe(1);

    // Still failing: no second case, no second message.
    await tick({ override: FAIL, afterRepair: FAIL });
    expect(caseRows().length).toBe(before + 1);
    expect((await call(admin.api, admin.csrf, "GET", `/api/admin/support/${id}`)).body.request.message_count).toBe(1);

    const audit = auditFor(id);
    expect(audit[0]).toMatchObject({ type: "support_request_created", by: "system", opened_by: "watchdog", check: "disk", code: "low_space", priority: "high" });

    // Passing again: a note, and Completed (nobody touched it).
    s = await tick({ override: PASS });
    expect(st(s, "disk").case_id).toBeUndefined();
    const after = (await call(admin.api, admin.csrf, "GET", `/api/admin/support/${id}`)).body.request;
    expect(after.status).toBe("completed");
    expect(after.conversation.at(-1).text).toMatch(/^Working again: the watchdog's disk space check passed /);
    expect(auditFor(id).at(-1)).toMatchObject({ type: "support_message_added", by: "system", opened_by: "watchdog", status: { from: "new", to: "completed" } });

    // The next failure opens a NEW case: the old one is closed.
    s = await failUntilCase();
    expect(st(s, "disk").case_id).not.toBe(id);
    expect(caseRows().length).toBe(before + 2);
    await tick({ override: PASS });
  });

  test("a case the team is working on keeps its status when the check passes", async () => {
    const s = await failUntilCase();
    const id = st(s, "disk").case_id;
    const moved = await call(admin.api, admin.csrf, "POST", `/api/admin/support/${id}/status`, { status: "in_progress" });
    expect(moved.status).toBe(200);
    await tick({ override: PASS });
    const r = (await call(admin.api, admin.csrf, "GET", `/api/admin/support/${id}`)).body.request;
    expect(r.status, "left to the team").toBe("in_progress");
    expect(r.conversation.at(-1).text).toMatch(/^Working again/);
  });

  test("the team's answer on a watchdog case is the team's, the built-in account's included", async () => {
    const s = await failUntilCase();
    const id = st(s, "disk").case_id;
    const a = await call(sa, saCsrf, "POST", `/api/admin/support/${id}/messages`, { text: "Looking at the disk now." });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    const last = a.body.request.conversation.at(-1);
    expect(last.team).toBe(true);
    expect(a.body.request.status, "a team answer keeps the status").toBe("new");
    // CONTROL: a user-backed admin's answer is the team's too.
    const b = await call(admin.api, admin.csrf, "POST", `/api/admin/support/${id}/messages`, { text: "On it." });
    expect(b.body.request.conversation.at(-1).team).toBe(true);
    await tick({ override: PASS });
  });

  test("a new problem on the same check is noted on its open case, not a second case", async () => {
    const A = { database: { ok: false, code: "write_failed" } }, B = { database: { ok: false, code: "boot_check_failed" } };
    const before = caseRows().length;
    let s = await tick({ reset: true, resetErrors: true, override: A, afterRepair: A });
    for (let i = 1; i < W.CASE_AFTER; i++) s = await tick({ override: A, afterRepair: A });
    const id = st(s, "database").case_id;
    expect(id).toMatch(/^SUP-/);
    for (let i = 0; i < W.CASE_AFTER; i++) s = await tick({ override: B, afterRepair: B });
    expect(st(s, "database").case_id).toBe(id);
    expect(caseRows().length, "still one case").toBe(before + 1);
    const r = (await call(admin.api, admin.csrf, "GET", `/api/admin/support/${id}`)).body.request;
    expect(r.message_count).toBe(2);
    expect(r.conversation[1].text).toContain(W.describe("database", "boot_check_failed").problem);
    expect(auditFor(id).map((x) => [x.type, x.code])).toEqual([["support_request_created", "write_failed"], ["support_message_added", "boot_check_failed"]]);
    await tick({ override: { database: { ok: true } } });
  });

  test("email mode opens no case; the app mode does (control)", async () => {
    const before = caseRows().length;
    const e = await call(sa, saCsrf, "PUT", "/api/admin/support-channel", { mode: "email", email: `help-${T}@example.com` });
    expect(e.status, JSON.stringify(e.body)).toBe(200);
    try {
      const s = await failUntilCase();
      expect(st(s, "disk").state).toBe("attention");
      expect(st(s, "disk").case_id).toBeUndefined();
      expect(caseRows().length).toBe(before);
    } finally {
      await call(sa, saCsrf, "PUT", "/api/admin/support-channel", { mode: "portal", email: "" });
    }
    const s = await failUntilCase();
    expect(st(s, "disk").case_id).toMatch(/^SUP-/);
    expect(caseRows().length).toBe(before + 1);
    await tick({ override: PASS });
  });
});

// ── 7. An older database is rebuilt ─────────────────────────────────────────
test("an older database's support_requests is rebuilt once: rows kept, NULL allowed", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wdc-mig-"));
  const up = fs.mkdtempSync(path.join(os.tmpdir(), "wdc-mig-up-"));
  const env = { ...process.env, DATA_DIR: dir, UPLOADS_DIR: up, BASE_URL: "http://localhost", NODE_OPTIONS: "" };
  const run = (code) => spawnSync(process.execPath, ["-e", code], { cwd: path.join(__dirname, ".."), env, encoding: "utf8" });
  try {
    // A fresh database, then its table put back to the 9.8 definition, with a request in it.
    let r = run(`
      const db = require("./db");
      db.pragma("foreign_keys = OFF");
      const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='support_requests'").get().sql
        .replace(/requester_id TEXT REFERENCES/, "requester_id TEXT NOT NULL REFERENCES");
      db.exec("DROP TABLE support_requests"); db.exec(sql);
      db.prepare("INSERT INTO users (id, email, nickname, first_name, last_name, password_hash, role, created_at) VALUES ('u1','old@example.com','old','Ol','D','x','participant','2026-01-01')").run();
      db.prepare("INSERT INTO support_requests (id, kind, subject, priority, status, requester_id, created_at, updated_at) VALUES ('SUP-0001','case','Old','normal','new','u1','2026-01-01','2026-01-01')").run();
      db.prepare("INSERT INTO support_messages (request_id, author_id, from_team, body, created_at) VALUES ('SUP-0001','u1',0,'hello','2026-01-01')").run();
      let threw = false; try { db.prepare("INSERT INTO support_requests (id, kind, subject, status, requester_id, created_at, updated_at) VALUES ('SUP-0002','case','x','new',NULL,'a','a')").run(); } catch (_) { threw = true; }
      console.log("BEFORE_NULL_REFUSED=" + threw);
    `);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("BEFORE_NULL_REFUSED=true");
    r = run(`
      const db = require("./db");
      const sql = db.prepare("SELECT sql FROM sqlite_master WHERE name='support_requests'").get().sql;
      const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='support_requests' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(x => x.name);
      db.prepare("INSERT INTO support_requests (id, kind, subject, status, requester_id, created_at, updated_at) VALUES ('SUP-0002','case','x','new',NULL,'a','a')").run();
      const rows = db.prepare("SELECT id, requester_id FROM support_requests ORDER BY id").all();
      const msgs = db.prepare("SELECT request_id, body FROM support_messages").all();
      db.pragma("foreign_keys = ON");
      db.prepare("DELETE FROM users WHERE id='u1'").run();
      const left = db.prepare("SELECT COUNT(*) AS n FROM support_messages").get().n;
      console.log("RESULT=" + JSON.stringify({ notNull: /requester_id\\s+TEXT\\s+NOT\\s+NULL/i.test(sql), idx, rows, msgs, left }));
    `);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("[migration] support_requests.requester_id may be NULL");
    const out = JSON.parse(r.stdout.split("RESULT=")[1]);
    expect(out).toEqual({
      notNull: false,
      idx: ["idx_support_requests_requester", "idx_support_requests_updated"],
      rows: [{ id: "SUP-0001", requester_id: "u1" }, { id: "SUP-0002", requester_id: null }],
      msgs: [{ request_id: "SUP-0001", body: "hello" }],
      left: 0, // the message still follows its request away with the person (cascade kept)
    });
    // A third start does nothing more.
    r = run(`require("./db"); console.log("OK")`);
    expect(r.stdout).not.toContain("[migration] support_requests");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(up, { recursive: true, force: true });
  }
});

// ── About & health names the case, and opens it for the support team ────────
test("About & health links the watchdog's case to the team's view of it", async ({ page }) => {
  const { loginViaApi, openSettingsSection } = require("./ui-admin-helpers");
  const s = await failUntilCase();
  const id = st(s, "disk").case_id;
  expect(id, "PRECONDITION: a case is open").toMatch(/^SUP-/);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await loginViaApi(page, "superadmin");
    await page.goto("/");
    await page.locator("#admin-page").waitFor({ state: "visible", timeout: 30000 });
    await page.locator("[data-action='admin-tab'][data-tab-id='admin-settings-tab']").first().click();
    await openSettingsSection(page, "health");
    const link = page.locator(`#system-health-body [data-action="sup-team-open"][data-id="${id}"]`);
    await expect(link).toHaveText(id);
    // CONTROL: the checks that are fine name no case.
    await expect(page.locator('#system-health-body [data-action="sup-team-open"]')).toHaveCount(1);
    await link.click();
    const dlg = page.locator("#support-team-overlay");
    await expect(dlg).toContainText("Watchdog: Disk space needs attention");
    await expect(dlg).toContainText("Opened by the server's watchdog");
  } finally {
    await tick({ override: PASS });
  }
});
