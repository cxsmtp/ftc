// @ts-check
//
// SETTINGS → BACKUPS, ON A SPAWNED SERVER (v9.10.0): what only a real start can
// show. Locked here:
//   • a restore staged in the app replaces the data at the next start, before the
//     database is read: the platform name saved before the backup is back, the
//     name saved after it is gone from the platform and kept in replaced-<time>;
//   • the start records it (`restore_applied`, by the superadmin who chose it) and
//     makes the email choice (mark-sent: the floor is set, recorded by `system`);
//   • only the newest BACKUP_KEEP backups stay; a backup already staged is not
//     touched by the pruning;
//   • the alerts poll stops saying a restore is waiting once it has applied.
// The routes, the format and the apply's file moves: tests/backups.api.spec.js.
const { test, expect, guardFixedPortSpec, request } = require("./isolated-test");
const { PORT_BASE } = require("./helpers");
const { H } = require("./event-admin-helpers");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const PORT = PORT_BASE + 172;
const SBASE = `http://127.0.0.1:${PORT}`;
let child = null, closed = null, dataDir, uploadsDir, out = "";

test.beforeEach(() => { guardFixedPortSpec(); });
test.beforeAll(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-restore-"));
  uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), "bk-restore-up-"));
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
      RESTART_SUPPORTED: "0", BACKUP_KEEP: "2", NODE_OPTIONS: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = c;
  c.stdout.on("data", (d) => { out += d; });
  c.stderr.on("data", (d) => { out += d; });
  closed = new Promise((resolve) => c.once("close", (code, signal) => { if (child === c) child = null; resolve({ code, signal }); }));
  const { readySpawnedServer } = require("./spawned-server");
  return readySpawnedServer({ base: SBASE, child: c, dataDir, spawnedAt, output: () => out });
}
async function signIn(pass) {
  const api = await request.newContext({ baseURL: SBASE });
  const csrf = (await (await api.get("/api/csrf-token")).json()).csrfToken;
  const li = await api.post("/api/login", { headers: H(csrf), data: { username: "superadmin", password: pass } });
  expect(li.ok(), await li.text()).toBeTruthy();
  return { api, csrf: (await (await api.get("/api/csrf-token")).json()).csrfToken };
}
async function stop(s) {
  const r = await s.api.post("/api/test/shutdown", { headers: H(s.csrf), data: { confirm: "shutdown" } });
  expect(r.ok(), await r.text()).toBeTruthy();
  await s.api.dispose();
  const end = await Promise.race([closed, new Promise((res) => setTimeout(() => res("timeout"), 30_000))]);
  expect(end, `stopped. Log:\n${out.slice(-1500)}`).toEqual({ code: 0, signal: null });
}
const rename = async (s, name) => {
  const r = await s.api.patch("/api/admin/settings", { headers: H(s.csrf), data: { platform_name: name } });
  expect(r.ok(), await r.text()).toBeTruthy();
};
const backupNow = async (s) => {
  const r = await s.api.post("/api/admin/backups", { headers: H(s.csrf), data: {} });
  expect(r.status(), await r.text()).toBe(200);
  return (await r.json()).name;
};

test("a staged restore replaces the data at the next start, is recorded, and makes the email choice", async () => {
  test.setTimeout(150_000);
  let s = await signIn(await boot());
  await rename(s, "Before the backup");
  const first = await backupNow(s);
  await rename(s, "After the backup");
  const second = await backupNow(s);
  const st = await s.api.post(`/api/admin/backups/${first}/restore`, { headers: H(s.csrf), data: { confirm: "restore", mail_choice: "mark_sent" } });
  expect(st.status(), await st.text()).toBe(200);
  // A third backup: only BACKUP_KEEP (2) stay, the staged copy untouched.
  const third = await backupNow(s);
  const kept = (await (await s.api.get("/api/admin/backups")).json()).backups.map((b) => b.name);
  expect(kept, "the newest two").toEqual([third, second]);
  expect(fs.existsSync(path.join(dataDir, "restore-pending", "ready", "hackathon.db")), "the staged restore is untouched").toBe(true);
  expect((await (await s.api.get("/api/admin/alerts")).json()).backup_restore_waiting).toBe(true);
  await stop(s);
  // What a cut start leaves behind goes at the next one.
  fs.mkdirSync(path.join(dataDir, "restore-pending", ".incoming-1-1"));
  fs.writeFileSync(path.join(dataDir, "app-backups", ".snapshot-1-1.db"), "x");
  fs.writeFileSync(path.join(dataDir, "app-backups", "hackarena-20260101T000000Z.habk.part"), "x");

  s = await signIn(await boot());
  try {
    expect(out).toContain("Restored from the backup made");
    const cfg = await (await s.api.get("/api/config")).json();
    expect(cfg.platform_name, "the data from before the backup").toBe("Before the backup");
    const replaced = fs.readdirSync(dataDir).filter((n) => /^replaced-\d{8}T\d{6}Z$/.test(n));
    expect(replaced.length).toBe(1);
    expect(fs.existsSync(path.join(dataDir, "restore-pending", "ready"))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, ".restore-applied.json")), "read once and removed").toBe(false);
    const Database = require("better-sqlite3");
    const old = new Database(path.join(dataDir, replaced[0], "hackathon.db"), { readonly: true });
    try { expect(old.prepare("SELECT value FROM settings WHERE key='platform_name'").get().value, "the replaced data is kept").toBe("After the backup"); }
    finally { old.close(); }
    const db = new Database(path.join(dataDir, "hackathon.db"), { readonly: true });
    try {
      const applied = db.prepare("SELECT changed_by, details FROM settings_events WHERE setting_key='backup' AND event_type='backup_restore_applied'").all();
      expect(applied.length).toBe(1);
      expect(applied[0].changed_by).toBe("superadmin");
      expect(JSON.parse(applied[0].details)).toMatchObject({ mail_choice: "mark_sent", replaced: replaced[0], source: first });
      const floor = db.prepare("SELECT value FROM settings WHERE key='restore_mail_floor_at'").get();
      expect(floor && Date.parse(floor.value), "the mark-sent floor is set").toBeGreaterThan(Date.now() - 120_000);
      const choice = db.prepare("SELECT changed_by, details FROM settings_events WHERE setting_key='restore_mail_floor_at'").all();
      expect(choice.length).toBe(1);
      expect(choice[0].changed_by).toBe("system");
      expect(JSON.parse(choice[0].details)).toMatchObject({ choice: "mark_sent", via: "in-app restore" });
    } finally { db.close(); }
    expect((await (await s.api.get("/api/admin/alerts")).json()).backup_restore_waiting).toBe(false);
    for (const left of ["restore-pending/.incoming-1-1", "app-backups/.snapshot-1-1.db", "app-backups/hackarena-20260101T000000Z.habk.part"]) {
      expect(fs.existsSync(path.join(dataDir, left)), `${left} cleared at the start`).toBe(false);
    }
    expect(fs.readdirSync(path.join(dataDir, "app-backups")).filter((n) => n.endsWith(".habk")).length, "control: the backups stay").toBe(2);
  } finally { await stop(s); }
});
