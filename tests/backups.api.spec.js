// @ts-check
//
// SETTINGS → BACKUPS (v9.10.0; lib/backup-format.js, lib/backups.js,
// lib/restore-apply.js, routes/backups.js). Locked here:
//   • the format, pure: a backup round-trips encrypted and plain; a wrong key, no
//     key, a key of the other kind, a changed byte, a cut file and an edited header
//     are each refused by name and leave nothing trusted; a name a backup may not
//     hold is refused when written and when read; a refused commit keeps nothing;
//   • the start-up apply, pure: the current files move to replaced-<time>, the
//     backup's take their place, a start cut half way resumes the same moves, a
//     newer backup is not applied, and only the newest three replaced-* stay;
//   • the routes, on the shared server: who reads, makes, downloads and restores
//     (ops.backup is a superadmin's and cannot be granted), the key shown only to
//     a superadmin and recorded by fingerprint (never the key, anywhere stored),
//     "I have saved it" only for the key in use, the alerts poll's attention keys
//     for ops.backup only, a backup made here holding the planted data by value,
//     and a restore staged only when checked whole, cancelled, refused when
//     tampered, made with another key, or by a newer version.
// The restart that applies a staged restore, the pruning and the email choice:
// tests/backups-restore.spec.js (a spawned server).
const { test, expect } = require("./isolated-test");
const { BASE, PARTICIPANT_PASS, apiLogin, TEST_DB_PATH, TEST_DATA_DIR } = require("./helpers");
const { H, makeParticipant } = require("./event-admin-helpers");
const F = require("../lib/backup-format");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");
const crypto = require("crypto");

test.use({ baseURL: BASE });

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
function fixture() {
  const d = tmp("bk-src-");
  fs.writeFileSync(path.join(d, "db"), crypto.randomBytes(300_000));
  fs.writeFileSync(path.join(d, "g"), "grading-secret");
  fs.writeFileSync(path.join(d, "a.zip"), crypto.randomBytes(1000));
  fs.writeFileSync(path.join(d, "e.zip"), "");
  return { d, files: [
    { name: "hackathon.db", path: path.join(d, "db") }, { name: ".grading-secret", path: path.join(d, "g") },
    { name: ".unsubscribe-secret", path: path.join(d, "missing"), optional: true },
    { name: "attachments/a.zip", path: path.join(d, "a.zip") }, { name: "attachments/e.zip", path: path.join(d, "e.zip") },
  ] };
}
async function refusal(file, key) {
  const out = path.join(tmp("bk-x-"), "x");
  try { await F.verifyAndExtract(file, key, out); return "ACCEPTED"; }
  catch (e) { return e.code || String(e); }
}

// ── The format ───────────────────────────────────────────────────────────────
test("a backup round-trips, encrypted and plain, file for file", async () => {
  const { d, files } = fixture();
  const key = { kind: "server_key", text: F.newServerKey() };
  expect(key.text).toMatch(/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
  for (const k of [key, { kind: "passphrase", text: "correct horse battery staple" }, null]) {
    const out = path.join(d, `o-${k ? k.kind : "plain"}.habk`);
    const w = await F.writeBackup({ files, out, key: k, meta: { app_version: "9.10.0" } });
    expect(w).toEqual({ bytes: fs.statSync(out).size, files: 4, encrypted: !!k });
    expect(fs.existsSync(`${out}.part`), "no part file left").toBe(false);
    const x = path.join(tmp("bk-x-"), "x");
    const r = await F.verifyAndExtract(out, k, x);
    expect(r.files.map((f) => f.n)).toEqual(["hackathon.db", ".grading-secret", "attachments/a.zip", "attachments/e.zip"]);
    expect(fs.readFileSync(path.join(x, "hackathon.db")).equals(fs.readFileSync(path.join(d, "db")))).toBe(true);
    expect(fs.readFileSync(path.join(x, "attachments", "a.zip")).equals(fs.readFileSync(path.join(d, "a.zip")))).toBe(true);
    expect(fs.statSync(path.join(x, "attachments", "e.zip")).size).toBe(0);
    expect(r.header.app_version).toBe("9.10.0");
    // Encrypted: the database's bytes are nowhere in the file in the clear.
    const raw = fs.readFileSync(out);
    const probe = fs.readFileSync(path.join(d, "db")).subarray(1000, 1064);
    if (k) expect(raw.includes(probe), "ciphertext only").toBe(false);
    if (k) expect(raw.includes(Buffer.from("grading-secret"))).toBe(false);
  }
});

test("a wrong, missing or other kind of key, a changed byte, a cut file and an edited header are refused", async () => {
  const { d, files } = fixture();
  const key = { kind: "server_key", text: F.newServerKey() };
  const out = path.join(d, "o.habk");
  await F.writeBackup({ files, out, key, meta: { app_version: "9.10.0" } });
  expect(await refusal(out, key), "control: the right key opens it").toBe("ACCEPTED");
  expect(await refusal(out, { kind: "server_key", text: F.newServerKey() })).toBe("backup_key_wrong");
  expect(await refusal(out, null)).toBe("backup_key_required");
  expect(await refusal(out, { kind: "passphrase", text: "a long enough passphrase" })).toBe("backup_key_kind");
  const raw = fs.readFileSync(out);
  const flip = Buffer.from(raw); flip[raw.length - 4000] ^= 1;
  fs.writeFileSync(path.join(d, "flip.habk"), flip);
  expect(await refusal(path.join(d, "flip.habk"), key)).toBe("backup_damaged");
  fs.writeFileSync(path.join(d, "cut.habk"), raw.subarray(0, raw.length - 3));
  expect(await refusal(path.join(d, "cut.habk"), key)).toBe("backup_damaged");
  const edited = Buffer.from(raw.toString("latin1").replace('"app_version":"9.10.0"', '"app_version":"9.10.1"'), "latin1");
  fs.writeFileSync(path.join(d, "hdr.habk"), edited);
  expect(await refusal(path.join(d, "hdr.habk"), key), "the header is authenticated").toBe("backup_damaged");
  fs.writeFileSync(path.join(d, "not.habk"), "hello\n");
  expect(await refusal(path.join(d, "not.habk"), null)).toBe("backup_not_a_backup");
  // Plain: a changed byte in the gzip stream is refused…
  const plain = path.join(d, "p.habk");
  await F.writeBackup({ files, out: plain, key: null });
  const pristine = fs.readFileSync(plain);
  const p = Buffer.from(pristine); p[p.length - 30] ^= 1; fs.writeFileSync(plain, p);
  expect(await refusal(plain, null)).toBe("backup_damaged");
  // …and so is a file edited and gzipped again (gzip's own checks all pass):
  // only the trailer's hashes can see it.
  const nl = pristine.indexOf(10, pristine.indexOf(10) + 1) + 1;   // after the magic and header lines
  const inner = zlib.gunzipSync(pristine.subarray(nl));
  const at = inner.indexOf(10) + 50;
  const changed = Buffer.from(inner); changed[at] ^= 1;
  const regz = path.join(d, "regz.habk");
  fs.writeFileSync(regz, Buffer.concat([pristine.subarray(0, nl), zlib.gzipSync(changed)]));
  const rx = path.join(d, "rx.habk");
  fs.writeFileSync(rx, Buffer.concat([pristine.subarray(0, nl), zlib.gzipSync(inner)]));
  expect(await refusal(rx, null), "control: re-gzipped unchanged, it opens").toBe("ACCEPTED");
  expect(await refusal(regz, null), "the hashes catch an edit gzip cannot").toBe("backup_damaged");
});

test("a name a backup may not hold is refused when written and when read; a refused commit keeps nothing", async () => {
  const { d, files } = fixture();
  for (const bad of ["../etc/passwd", "attachments/../x", "attachments/sub/x.zip", "logs/app.jsonl", ".smtp-key", ".backup-key", "/abs"]) {
    expect(F.allowedName(bad), bad).toBe(false);
    await expect(F.writeBackup({ files: [{ name: bad, path: path.join(d, "g") }], out: path.join(d, "bad.habk"), key: null })).rejects.toMatchObject({ code: "backup_name_refused" });
  }
  for (const ok of ["hackathon.db", ".grading-secret", ".unsubscribe-secret", "attachments/3f2a.zip"]) expect(F.allowedName(ok), ok).toBe(true);
  // Read: a plain backup built by hand naming a path outside the folder.
  const body = Buffer.concat([Buffer.from(`F ${JSON.stringify({ n: "../escaped", s: 2 })}\nhi`), Buffer.from(`E {"files":[],"set":"x"}\n`)]);
  const forged = path.join(d, "forged.habk");
  fs.writeFileSync(forged, Buffer.concat([Buffer.from(`${F.MAGIC}\n${JSON.stringify({ format: 1, created_at: new Date().toISOString(), app_version: "9.10.0", encrypted: false })}\n`), zlib.gzipSync(body)]));
  const x = path.join(tmp("bk-x-"), "x");
  await expect(F.verifyAndExtract(forged, null, x)).rejects.toMatchObject({ code: "backup_damaged" });
  expect(fs.existsSync(path.join(path.dirname(x), "escaped")), "nothing written outside").toBe(false);
  // A file claiming more than the disk can take is refused before a byte is written.
  const huge = path.join(d, "huge.habk");
  fs.writeFileSync(huge, Buffer.concat([Buffer.from(`${F.MAGIC}\n${JSON.stringify({ format: 1, created_at: new Date().toISOString(), app_version: "9.10.0", encrypted: false })}\n`),
    zlib.gzipSync(Buffer.from(`F ${JSON.stringify({ n: "hackathon.db", s: 1e15 })}\nxx`))]));
  const hx = path.join(tmp("bk-x-"), "x");
  await expect(F.verifyAndExtract(huge, null, hx)).rejects.toMatchObject({ code: "backup_no_room" });
  expect(fs.existsSync(path.join(hx, "hackathon.db")), "nothing written").toBe(false);
  // beforeCommit refusing: no backup, no part file.
  const out = path.join(d, "refused.habk");
  await expect(F.writeBackup({ files, out, key: null, beforeCommit: () => { throw new F.BackupError("backup_admin_access_ended", "no"); } })).rejects.toMatchObject({ code: "backup_admin_access_ended" });
  expect(fs.existsSync(out)).toBe(false);
  expect(fs.existsSync(`${out}.part`)).toBe(false);
});

// ── The start-up apply ───────────────────────────────────────────────────────
test("the start-up apply swaps the files, resumes a cut start, refuses a newer backup and keeps three replaced folders", async () => {
  const { applyPendingRestore, REPLACED_KEEP } = require("../lib/restore-apply");
  const d = tmp("bk-apply-");
  const ready = path.join(d, "restore-pending", "ready");
  const stage = (ver) => {
    fs.mkdirSync(path.join(ready, "attachments"), { recursive: true });
    fs.writeFileSync(path.join(ready, "hackathon.db"), "NEW-DB");
    fs.writeFileSync(path.join(ready, "attachments", "n.zip"), "new");
    fs.writeFileSync(path.join(ready, ".grading-secret"), "new-g");
    fs.writeFileSync(path.join(ready, "RESTORE.json"), JSON.stringify({ app_version: ver, mail_choice: "mark_sent", staged_by: "superadmin", backup_created_at: "2026-12-01T00:00:00.000Z" }));
  };
  fs.writeFileSync(path.join(d, "hackathon.db"), "OLD-DB");
  fs.writeFileSync(path.join(d, "hackathon.db-wal"), "OLD-WAL");
  fs.mkdirSync(path.join(d, "attachments"));
  fs.writeFileSync(path.join(d, "attachments", "o.zip"), "old");
  fs.writeFileSync(path.join(d, ".unsubscribe-secret"), "old-u");
  expect(applyPendingRestore({ dataDir: d, version: "9.10.0" }), "nothing staged").toBeNull();
  stage("10.0.0");
  expect(applyPendingRestore({ dataDir: d, version: "9.10.0" })).toEqual({ applied: false, reason: "backup_newer_version" });
  expect(fs.readFileSync(path.join(d, "hackathon.db"), "utf8"), "a newer backup changes nothing").toBe("OLD-DB");
  fs.writeFileSync(path.join(ready, "RESTORE.json"), JSON.stringify({ app_version: "9.9.0", mail_choice: "mark_sent", staged_by: "superadmin" }));
  // A start cut after the database moved: the journal names the folder, and the
  // next start finishes the same moves.
  const name = "replaced-20261201T000000Z";
  fs.writeFileSync(path.join(ready, "APPLYING"), name);
  fs.mkdirSync(path.join(d, name));
  fs.renameSync(path.join(d, "hackathon.db"), path.join(d, name, "hackathon.db"));
  const r = applyPendingRestore({ dataDir: d, version: "9.10.0" });
  expect(r).toEqual({ applied: true, replaced: name });
  expect(fs.readFileSync(path.join(d, "hackathon.db"), "utf8")).toBe("NEW-DB");
  expect(fs.existsSync(path.join(d, "hackathon.db-wal")), "the old write-ahead log never replays over the backup").toBe(false);
  expect(fs.readFileSync(path.join(d, name, "hackathon.db-wal"), "utf8")).toBe("OLD-WAL");
  expect(fs.readFileSync(path.join(d, name, "hackathon.db"), "utf8")).toBe("OLD-DB");
  expect(fs.readdirSync(path.join(d, "attachments"))).toEqual(["n.zip"]);
  expect(fs.readFileSync(path.join(d, name, "attachments", "o.zip"), "utf8")).toBe("old");
  expect(fs.existsSync(path.join(d, ".unsubscribe-secret")), "a key the backup lacks is not kept beside its data").toBe(false);
  expect(fs.existsSync(ready)).toBe(false);
  const note = JSON.parse(fs.readFileSync(path.join(d, ".restore-applied.json"), "utf8"));
  expect(note).toMatchObject({ replaced: name, mail_choice: "mark_sent", staged_by: "superadmin" });
  // Pruning: only the newest REPLACED_KEEP stay.
  for (const n of ["replaced-20250101T000000Z", "replaced-20250201T000000Z", "replaced-20250301T000000Z"]) fs.mkdirSync(path.join(d, n));
  stage("9.9.0");
  applyPendingRestore({ dataDir: d, version: "9.10.0", now: new Date("2026-12-02T00:00:00Z") });
  const kept = fs.readdirSync(d).filter((n) => n.startsWith("replaced-")).sort();
  expect(kept.length).toBe(REPLACED_KEEP);
  expect(kept).toEqual(["replaced-20250301T000000Z", "replaced-20261201T000000Z", "replaced-20261202T000000Z"]);
});

// ── The routes ───────────────────────────────────────────────────────────────
const dbRows = (sql, ...args) => {
  const Database = require("better-sqlite3");
  const db = new Database(TEST_DB_PATH, { readonly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
};
const U = {};
const PLANT = `Backupplant${Date.now()}`;
test.beforeAll(async () => {
  test.setTimeout(180_000);
  const { api: sa, csrf } = await apiLogin("superadmin");
  try {
    U.admin = await makeParticipant(sa, csrf, "bkadmin");
    const a = await sa.patch(`/api/admin/users/${U.admin.id}/role`, { headers: H(csrf), data: { role: "admin" } });
    expect(a.ok(), await a.text()).toBeTruthy();
    // The account a backup must hold, by its surname.
    U.plant = await makeParticipant(sa, csrf, "bkplant");
    const p = await sa.put(`/api/admin/participants/${U.plant.id}`, { headers: H(csrf), data: { lastName: PLANT } });
    expect(p.ok(), await p.text()).toBeTruthy();
    expect(dbRows("SELECT COUNT(*) c FROM users WHERE last_name=?", PLANT)[0].c, "control: the surname is stored").toBe(1);
  } finally { await sa.dispose(); }
});

test("who reads, makes, downloads and restores; ops.backup cannot be granted", async () => {
  const sa = await apiLogin("superadmin");
  const ad = await apiLogin(U.admin.email, PARTICIPANT_PASS);
  try {
    const g = await ad.api.get("/api/admin/backups");
    expect(g.status(), await g.text()).toBe(200);
    const o = await g.json();
    expect(o.encryption).toBe("server_key");
    expect(o.restart).toEqual({ supported: false });
    expect(JSON.stringify(o)).not.toMatch(/[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/);
    for (const [m, p, data] of [["post", "/api/admin/backups", {}], ["post", "/api/admin/backups/key/reveal", {}], ["post", "/api/admin/backups/key/saved", { fingerprint: "0".repeat(16) }],
      ["post", "/api/admin/backups/hackarena-20260101T000000Z.habk/restore", { confirm: "restore", mail_choice: "resend" }], ["delete", "/api/admin/backups/restore", undefined]]) {
      const r = await ad.api[m](p, { headers: H(ad.csrf), data });
      expect(r.status(), `admin ${m} ${p}: ${await r.text()}`).toBe(403);
      expect((await r.json()).permission, `${m} ${p}`).toBe("ops.backup");
    }
    const dl = await ad.api.get("/api/admin/backups/hackarena-20260101T000000Z.habk/download");
    expect(dl.status()).toBe(403);
    const role = await sa.api.post("/api/admin/roles", { headers: H(sa.csrf), data: { label: `Backup grant ${Date.now()}`, scope_mode: "all", permissions: ["settings.view", "ops.backup"] } });
    expect(role.status(), await role.text()).toBe(400);
    expect((await role.json()).code).toBe("role_permission_not_grantable");
    // The attention keys ride the alerts poll for ops.backup only.
    const aa = await (await ad.api.get("/api/admin/alerts")).json();
    expect("backup_key_unsaved" in aa).toBe(false);
    expect("backup_restore_waiting" in aa).toBe(false);
  } finally { await Promise.all([sa.api.dispose(), ad.api.dispose()]); }
});

test("the key: shown to a superadmin, recorded by fingerprint only, saved only for the key in use", async () => {
  const sa = await apiLogin("superadmin");
  try {
    const none = await (await sa.api.get("/api/admin/alerts")).json();
    expect(none.backup_key_unsaved, "no key yet: nothing to save, no banner").toBe(false);
    const r = await sa.api.post("/api/admin/backups/key/reveal", { headers: H(sa.csrf), data: {} });
    expect(r.status(), await r.text()).toBe(200);
    expect(r.headers()["cache-control"]).toBe("no-store");
    const { key, fingerprint } = await r.json();
    expect(key).toMatch(/^([0-9A-Z]{4}-){7}[0-9A-Z]{4}$/);
    expect(fs.readFileSync(path.join(TEST_DATA_DIR, ".backup-key"), "utf8").trim()).toBe(key);
    expect(fs.statSync(path.join(TEST_DATA_DIR, ".backup-key")).mode & 0o777).toBe(0o600);
    expect((await (await sa.api.get("/api/admin/alerts")).json()).backup_key_unsaved, "a key exists and is not saved").toBe(true);
    const again = await (await sa.api.post("/api/admin/backups/key/reveal", { headers: H(sa.csrf), data: {} })).json();
    expect(again.key, "made once").toBe(key);
    const wrong = await sa.api.post("/api/admin/backups/key/saved", { headers: H(sa.csrf), data: { fingerprint: "f".repeat(16) } });
    expect(wrong.status()).toBe(409);
    expect((await wrong.json()).code).toBe("backup_key_changed");
    expect((await (await sa.api.get("/api/admin/alerts")).json()).backup_key_unsaved, "a wrong fingerprint saves nothing").toBe(true);
    const ok = await sa.api.post("/api/admin/backups/key/saved", { headers: H(sa.csrf), data: { fingerprint } });
    expect(ok.status(), await ok.text()).toBe(200);
    expect((await (await sa.api.get("/api/admin/alerts")).json()).backup_key_unsaved).toBe(false);
    expect((await (await sa.api.get("/api/admin/backups")).json()).key_saved).toBe(true);
    const viewed = dbRows("SELECT details FROM settings_events WHERE setting_key='backup' AND event_type='backup_key_viewed'");
    expect(viewed.length).toBe(2);
    expect(JSON.parse(viewed[0].details)).toMatchObject({ fingerprint });
    expect(JSON.parse(viewed[0].details).ip).toBeTruthy();
    // The key is in no stored row and no log line.
    const plain = key.replace(/-/g, "");
    for (const t of ["settings", "settings_events", "orphan_events"]) {
      const all = JSON.stringify(dbRows(`SELECT * FROM ${t}`));
      expect(all.includes(key) || all.includes(plain), t).toBe(false);
    }
    const logs = path.join(TEST_DATA_DIR, "logs");
    for (const f of fs.readdirSync(logs)) { const t = fs.readFileSync(path.join(logs, f), "utf8"); expect(t.includes(key) || t.includes(plain), f).toBe(false); }
    U.key = key;
  } finally { await sa.api.dispose(); }
});

test("a backup made here holds the platform's data, opened with the server's key, and is recorded", async () => {
  test.setTimeout(90_000);
  const sa = await apiLogin("superadmin");
  try {
    const m = await sa.api.post("/api/admin/backups", { headers: H(sa.csrf), data: {} });
    expect(m.status(), await m.text()).toBe(200);
    const made = await m.json();
    expect(made).toMatchObject({ ok: true, encrypted: true, key_kind: "server_key" });
    expect(made.name).toMatch(/^hackarena-\d{8}T\d{6}Z(-\d+)?\.habk$/);
    const list = (await (await sa.api.get("/api/admin/backups")).json()).backups;
    expect(list.map((b) => b.name)).toContain(made.name);
    const dl = await sa.api.get(`/api/admin/backups/${made.name}/download`);
    expect(dl.status()).toBe(200);
    expect(dl.headers()["content-disposition"]).toContain(made.name);
    const file = path.join(tmp("bk-dl-"), made.name);
    fs.writeFileSync(file, await dl.body());
    expect(await refusal(file, null), "encrypted: no key, no data").toBe("backup_key_required");
    const x = path.join(tmp("bk-x-"), "x");
    await F.verifyAndExtract(file, { kind: "server_key", text: U.key }, x);
    const Database = require("better-sqlite3");
    const db = new Database(path.join(x, "hackathon.db"), { readonly: true });
    try { expect(db.prepare("SELECT COUNT(*) c FROM users WHERE last_name=?").get(PLANT).c, "the planted account, by value").toBe(1); }
    finally { db.close(); }
    expect(fs.readFileSync(path.join(x, ".unsubscribe-secret")).equals(fs.readFileSync(path.join(TEST_DATA_DIR, ".unsubscribe-secret")))).toBe(true);
    for (const never of [".backup-key", ".smtp-key", ".superadmin-password", "logs"]) expect(fs.existsSync(path.join(x, never)), never).toBe(false);
    const rec = dbRows("SELECT event_type, details FROM settings_events WHERE setting_key='backup' AND event_type IN ('backup_made','backup_downloaded') ORDER BY changed_at");
    expect(rec.map((r) => r.event_type)).toEqual(["backup_made", "backup_downloaded"]);
    expect(JSON.parse(rec[0].details)).toMatchObject({ name: made.name, encrypted: true, reason: "manual" });
    U.made = made.name;
  } finally { await sa.api.dispose(); }
});

test("a restore is staged only when checked whole; tampered, foreign and newer backups are refused; it can be cancelled", async () => {
  test.setTimeout(90_000);
  const sa = await apiLogin("superadmin");
  const ready = path.join(TEST_DATA_DIR, "restore-pending", "ready");
  try {
    const no = await sa.api.post(`/api/admin/backups/${U.made}/restore`, { headers: H(sa.csrf), data: { confirm: "restore" } });
    expect((await no.json()).code).toBe("restore_mail_choice_required");
    const nc = await sa.api.post(`/api/admin/backups/${U.made}/restore`, { headers: H(sa.csrf), data: { mail_choice: "resend" } });
    expect((await nc.json()).code).toBe("restore_confirm_required");
    expect(fs.existsSync(ready)).toBe(false);
    const upload = (buf, extra = {}) => sa.api.post("/api/admin/backups/restore", { headers: { "X-CSRF-Token": sa.csrf },
      multipart: { confirm: "restore", mail_choice: "mark_sent", ...extra, file: { name: "b.habk", mimeType: "application/octet-stream", buffer: buf } } });
    const good = fs.readFileSync(path.join(TEST_DATA_DIR, "app-backups", U.made));
    const bad = Buffer.from(good); bad[bad.length - 2000] ^= 1;
    const t = await upload(bad);
    expect(t.status()).toBe(400);
    expect((await t.json()).code).toBe("backup_damaged");
    expect(fs.existsSync(ready), "nothing staged").toBe(false);
    // Another server's backup: refused without its key, staged with it.
    const { files } = fixture();
    const otherKey = F.newServerKey();
    const foreign = path.join(tmp("bk-f-"), "f.habk");
    await F.writeBackup({ files, out: foreign, key: { kind: "server_key", text: otherKey }, meta: { app_version: "9.9.0" } });
    const fk = await upload(fs.readFileSync(foreign));
    expect((await fk.json()).code).toBe("backup_key_wrong");
    const newer = path.join(tmp("bk-n-"), "n.habk");
    await F.writeBackup({ files, out: newer, key: { kind: "server_key", text: otherKey }, meta: { app_version: "99.0.0" } });
    const nv = await upload(fs.readFileSync(newer), { key: otherKey });
    expect(nv.status()).toBe(409);
    expect((await nv.json()).code).toBe("restore_newer_version");
    const fy = await upload(fs.readFileSync(foreign), { key: otherKey.toLowerCase().replace(/-/g, " ") });
    expect(fy.status(), await fy.text()).toBe(200);
    expect((await fy.json()).staged).toMatchObject({ source: "upload", mail_choice: "mark_sent", app_version: "9.9.0" });
    expect(fs.readFileSync(path.join(ready, "hackathon.db")).equals(fs.readFileSync(files[0].path))).toBe(true);
    expect((await (await sa.api.get("/api/admin/alerts")).json()).backup_restore_waiting).toBe(true);
    // A listed backup replaces the staged one.
    const own = await sa.api.post(`/api/admin/backups/${U.made}/restore`, { headers: H(sa.csrf), data: { confirm: "restore", mail_choice: "resend" } });
    expect(own.status(), await own.text()).toBe(200);
    expect((await own.json()).staged).toMatchObject({ source: U.made, mail_choice: "resend" });
    const c = await sa.api.delete("/api/admin/backups/restore", { headers: H(sa.csrf) });
    expect(c.status()).toBe(200);
    expect(fs.existsSync(ready)).toBe(false);
    expect((await sa.api.delete("/api/admin/backups/restore", { headers: H(sa.csrf) })).status()).toBe(404);
    expect((await (await sa.api.get("/api/admin/alerts")).json()).backup_restore_waiting).toBe(false);
    const ev = dbRows("SELECT event_type FROM settings_events WHERE setting_key='backup' AND event_type LIKE 'backup_restore_%' ORDER BY changed_at").map((r) => r.event_type);
    expect(ev).toEqual(["backup_restore_refused", "backup_restore_refused", "backup_restore_refused", "backup_restore_staged", "backup_restore_staged", "backup_restore_cancelled"]);
    expect(fs.readdirSync(path.join(TEST_DATA_DIR, "restore-pending")).filter((n) => n.startsWith(".incoming")), "no checked copy left").toEqual([]);
  } finally { await sa.api.dispose(); }
});
