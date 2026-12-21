"use strict";

// IN-APP BACKUPS (Settings → Backups; routes/backups.js). The format and its
// encryption are lib/backup-format.js; applying a staged restore at start-up,
// before the database opens, is lib/restore-apply.js.
//
// What a backup holds: the database (a consistent copy through SQLite's online
// backup), every attachment, and the two keys whose loss breaks things already
// handed out (.grading-secret, .unsubscribe-secret). Never: the logs (their own
// retention; host backups copy them), staged uploads (a minute's life), the
// superadmin password file, the maintenance gate, the mail-server password's key
// (.smtp-key: with it a backup would hold that password), the backup key itself,
// earlier backups or a staged restore.
//
// Encryption is on by default. The key, in order:
//   BACKUP_PASSPHRASE   (at least 16 characters) wins: kind `passphrase`;
//   BACKUP_ENCRYPTION=off and no passphrase: backups are plain (Settings says so);
//   else this server's own key, `.backup-key` in DATA_DIR (0600, made once, `wx`):
//   8 groups of 4 letters and digits. It is shown only to a superadmin
//   (`ops.backup`), each showing recorded, until they confirm "I have saved it"
//   (settings `backup_key_saved`: the key's fingerprint, who and when); until
//   then the admin header says the key has not been saved. It is never emailed,
//   logged or put in a backup: a backup is only as safe as the key kept apart
//   from it, and only a key kept OFF this server restores it after a disk loss.
//
// Schedule: the first backup BACKUP_FIRST_DELAY_MS (1 min) after start, then
// every BACKUP_INTERVAL_HOURS (24; 0 turns the schedule off); the newest
// BACKUP_KEEP (14) are kept, the rest deleted after each new one. A scheduled
// backup waits while the database failed its start-up check (a damaged copy
// must not rotate good ones out). Nothing runs on a timer under NODE_ENV=test.
// One backup at a time; a stop (gracefulShutdown) cancels one in flight.
//
// Restore: a backup (uploaded, or one of the list) is checked end to end
// (checkRestore), then, the admin asked again, staged (commitStagedRestore) in
// DATA_DIR/restore-pending/ready with RESTORE.json (who, when, the
// email choice). The next start applies it before anything else reads the data
// (lib/restore-apply.js): the current files move to DATA_DIR/replaced-<time>/,
// the backup's take their place, then `finishAppliedRestore` records it and
// makes the email choice (the same as scripts/restore-mail.sh).

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const db = require("../db");
const { DATA_DIR, PLATFORM_VERSION } = require("./config");
const F = require("./backup-format");
const { swallowed } = require("./best-effort");
const { now } = require("./time");
const { log } = require("./log");
const { normaliseHumanCode } = require("./human-code");

const KEY_PATH = path.join(DATA_DIR, ".backup-key");
const RESTORE_DIR = path.join(DATA_DIR, "restore-pending");
const APPLIED_NOTE = path.join(DATA_DIR, ".restore-applied.json");
const DEFAULT_BACKUP_DIR = path.join(DATA_DIR, "app-backups");
const ATTACHMENTS = path.join(DATA_DIR, "attachments");
const ATTACHMENTS_IN_BACKUP = "attachments";
const BACKUP_NAME_RE = /^hackarena-\d{8}T\d{6}Z(?:-\d+)?\.habk$/;
const KEY_SAVED_SETTING = "backup_key_saved";
const LAST_SETTING = "backup_last";
const BACKUP_FIRST_DELAY_MS = 60_000;

function _int(v, def, min, max) {
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) && n >= min && n <= max ? n : def;
}
const BACKUP_DIR = path.resolve(String(process.env.APP_BACKUP_DIR || "").trim() || DEFAULT_BACKUP_DIR);
const BACKUP_INTERVAL_HOURS = _int(process.env.BACKUP_INTERVAL_HOURS, 24, 0, 24 * 30);
const BACKUP_KEEP = _int(process.env.BACKUP_KEEP, 14, 1, 365);

function _get(key) { return db.prepare("SELECT value FROM settings WHERE key=?").get(key)?.value ?? null; }
function _put(key, value) { db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value); }
function _audit() { return require("./audit"); }
function _json(raw) { try { const v = JSON.parse(raw); return v && typeof v === "object" ? v : null; } catch { return null; } }

// ── The key ──────────────────────────────────────────────────────────────────

/**
 * How backups are encrypted now: {mode: "passphrase"|"server_key"|"off"|"broken",
 * reason?}. `broken`: BACKUP_PASSPHRASE is set but too short, or the key file
 * exists and cannot be read as a key; no backup is written then (a backup
 * nobody could open, or a plain one nobody chose, is worse than none).
 */
function encryptionMode(env = process.env) {
  const pass = env.BACKUP_PASSPHRASE;
  if (pass != null && pass !== "") {
    return String(pass).normalize("NFC").length >= F.PASSPHRASE_MIN ? { mode: "passphrase" } : { mode: "broken", reason: "passphrase_short" };
  }
  if (["off", "0", "false", "no"].includes(String(env.BACKUP_ENCRYPTION || "").trim().toLowerCase())) return { mode: "off" };
  const k = _readKeyFile();
  if (k === undefined) return { mode: "broken", reason: "key_unreadable" };
  return { mode: "server_key" };
}

// The key file: the key, null (none yet), or undefined (present but unusable).
function _readKeyFile() {
  let raw;
  try { raw = fs.readFileSync(KEY_PATH, "utf8"); }
  catch (e) { if (e.code === "ENOENT") return null; swallowed("backups:key-read", e, { level: "warn" }); return undefined; }
  const k = raw.trim();
  return normaliseHumanCode(k).length === F.KEY_CHARS ? k : undefined;
}
function _serverKey({ create }) {
  const k = _readKeyFile();
  if (k) return k;
  if (k === undefined || !create) return null;
  const key = F.newServerKey();
  try { fs.writeFileSync(KEY_PATH, key + "\n", { mode: 0o600, flag: "wx" }); return key; }
  catch (e) {
    if (e.code === "EEXIST") return _readKeyFile() || null;
    throw e;
  }
}
/** The key a new backup is written with ({kind, text}), null for plain, or a BackupError. */
function _keyForWriting() {
  const m = encryptionMode();
  if (m.mode === "off") return null;
  if (m.mode === "passphrase") return { kind: "passphrase", text: process.env.BACKUP_PASSPHRASE };
  if (m.mode === "broken") throw new F.BackupError(m.reason === "passphrase_short" ? "backup_passphrase_short" : "backup_key_unreadable",
    m.reason === "passphrase_short" ? `BACKUP_PASSPHRASE is shorter than ${F.PASSPHRASE_MIN} characters, so no backup is made. Make it longer and restart.`
      : "This server's backup key file cannot be read, so no backup is made. Check .backup-key in the data folder.");
  return { kind: "server_key", text: _serverKey({ create: true }) };
}
function keyFingerprint(text) { return crypto.createHash("sha256").update(normaliseHumanCode(text)).digest("hex").slice(0, 16); }

/** Whether this server's key is still to be saved by a superadmin (only in server_key mode). */
function keyStatus() {
  const m = encryptionMode();
  if (m.mode !== "server_key") return { mode: m.mode, reason: m.reason || null, key_exists: false, saved: null };
  const k = _readKeyFile();
  const saved = _json(_get(KEY_SAVED_SETTING));
  const ok = !!(k && saved && saved.fp === keyFingerprint(k));
  return { mode: "server_key", key_exists: !!k, saved: ok ? { at: saved.at || null } : null };
}
/** The key, made now if there is none, for a superadmin to read. Recorded by the route. */
function revealKey() {
  const m = encryptionMode();
  if (m.mode !== "server_key") throw new F.BackupError("backup_key_not_in_use", m.mode === "passphrase"
    ? "Backups are encrypted with BACKUP_PASSPHRASE, set where the server runs; there is no key to show."
    : m.mode === "off" ? "Backups are not encrypted (BACKUP_ENCRYPTION=off)." : "This server's backup key file cannot be read.");
  return _serverKey({ create: true });
}
/** A superadmin confirms they have saved the key shown (its fingerprint must be the key in use). */
function markKeySaved(fp, by) {
  const k = _readKeyFile();
  if (!k || fp !== keyFingerprint(k)) return false;
  _put(KEY_SAVED_SETTING, JSON.stringify({ fp, at: now().toISOString(), by }));
  return true;
}

// ── Backups ──────────────────────────────────────────────────────────────────

let _running = null;        // { promise, abort }
let _stopped = false;
let _timer = null;
let _isHealthy = () => true;

function backupsBusy() { return !!_running; }

function _name(at) {
  const stamp = at.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  let name = `hackarena-${stamp}.habk`, i = 1;
  while (fs.existsSync(path.join(BACKUP_DIR, name))) name = `hackarena-${stamp}-${i++}.habk`;
  return name;
}

/**
 * Make one backup now. `reason` ("scheduled" | "manual"), `by` (who; "system"),
 * `ctx` (the request's context, spread into the record). Resolves
 * {ok:true, name, bytes, encrypted, files} or {ok:false, code, error}; refuses
 * a second while one runs ({ok:false, code:"backup_running"}).
 */
function runBackup({ reason = "manual", by = "system", ctx = {}, recheck = null } = {}) {
  if (_running) return Promise.resolve({ ok: false, code: "backup_running", error: "A backup is already being made." });
  if (_stopped) return Promise.resolve({ ok: false, code: "backup_stopping", error: "The server is stopping." });
  const abort = new AbortController();
  const promise = (async () => {
    const started = Date.now();
    let snapshot = null;
    try {
      const key = _keyForWriting();
      await fs.promises.mkdir(BACKUP_DIR, { recursive: true, mode: 0o700 });
      snapshot = path.join(BACKUP_DIR, `.snapshot-${process.pid}-${started}.db`);
      await db.backup(snapshot, { progress: () => { if (abort.signal.aborted) throw new F.BackupError("backup_cancelled", "The backup was stopped."); return 512; } });
      if (abort.signal.aborted) throw new F.BackupError("backup_cancelled", "The backup was stopped.");
      const files = [{ name: "hackathon.db", path: snapshot }];
      for (const n of [".grading-secret", ".unsubscribe-secret"]) files.push({ name: n, path: path.join(DATA_DIR, n), optional: true });
      let ents = [];
      try { ents = await fs.promises.readdir(ATTACHMENTS, { withFileTypes: true }); }
      catch (e) { if (e.code !== "ENOENT") throw e; }
      // A name inside the backup (lib/backup-format.js allowedName), never a stored path.
      for (const e of ents) {
        const inBackup = `${ATTACHMENTS_IN_BACKUP}/${e.name}`;
        if (e.isFile() && F.allowedName(inBackup)) files.push({ name: inBackup, path: path.join(ATTACHMENTS, e.name), optional: true });
      }
      const name = _name(now());
      // A backup asked for by an admin is kept only if they still may (asked with
      // no await before the file takes its name); a scheduled one has no asker.
      const beforeCommit = typeof recheck === "function" ? () => {
        const denied = recheck();
        if (denied) throw new F.BackupError("backup_admin_access_ended", denied.error || "Your access changed while the backup was being made, so it was not kept.");
      } : null;
      const r = await F.writeBackup({ files, out: path.join(BACKUP_DIR, name), key, meta: { app_version: PLATFORM_VERSION }, signal: abort.signal, beforeCommit });
      const pruned = _prune();
      const result = { ok: true, name, bytes: r.bytes, encrypted: r.encrypted, key_kind: key ? key.kind : null, files: r.files, ms: Date.now() - started };
      _put(LAST_SETTING, JSON.stringify({ at: now().toISOString(), ok: true, name, bytes: r.bytes, encrypted: r.encrypted, reason }));
      _audit().runTxnWithMirrorBuffer(() => _audit().recordSettingsEvent("backup", "backup_made",
        by, { name, bytes: r.bytes, encrypted: r.encrypted, key_kind: result.key_kind, files: r.files, reason, pruned, ...ctx }));
      return result;
    } catch (e) {
      const code = e instanceof F.BackupError ? e.code : "backup_failed";
      const error = e instanceof F.BackupError ? e.message : "The backup could not be written. The server log says why.";
      if (!(e instanceof F.BackupError)) log.error({ code: e && e.code, err: e && e.message }, "Backup failed");
      try {
        _put(LAST_SETTING, JSON.stringify({ at: now().toISOString(), ok: false, code, reason }));
        _audit().runTxnWithMirrorBuffer(() => _audit().recordSettingsEvent("backup", "backup_failed", by, { code, reason, ...ctx }));
      } catch (e2) { swallowed("backups:record-failure", e2, { level: "warn" }); }
      return { ok: false, code, error };
    } finally {
      if (snapshot) await fs.promises.rm(snapshot, { force: true }).catch((e) => swallowed("backups:snapshot-rm", e));
      _running = null;
    }
  })();
  _running = { promise, abort };
  return promise;
}

/** Delete all but the newest BACKUP_KEEP backups; returns how many went. */
function _prune() {
  const list = listBackups({ headers: false });
  let n = 0;
  for (const b of list.slice(BACKUP_KEEP)) {
    try { fs.rmSync(path.join(BACKUP_DIR, b.name)); n++; } catch (e) { swallowed("backups:prune", e, { level: "warn" }); }
  }
  return n;
}

/**
 * The backups, newest first: [{name, bytes, created_at, encrypted, key_kind,
 * app_version}] (`headers:false`: name, bytes and mtime only). A file that is
 * not a backup is left out.
 */
function listBackups({ headers = true } = {}) {
  let ents;
  try { ents = fs.readdirSync(BACKUP_DIR, { withFileTypes: true }); }
  catch (e) { if (e.code !== "ENOENT") swallowed("backups:list", e, { level: "warn" }); return []; }
  const out = [];
  for (const e of ents) {
    if (!e.isFile() || !BACKUP_NAME_RE.test(e.name)) continue;
    let st; try { st = fs.statSync(path.join(BACKUP_DIR, e.name)); } catch (err) { swallowed("backups:stat", err); continue; }
    out.push({ name: e.name, bytes: st.size, mtime: st.mtimeMs });
  }
  // Newest first: by the time in the name, then by the number a backup made in
  // the same second carries (`-1`, `-2`: text order would put `-1` first).
  const key = (n) => { const m = /^hackarena-(\d{8}T\d{6}Z)(?:-(\d+))?\.habk$/.exec(n); return [m[1], Number(m[2] || 0)]; };
  out.sort((a, b) => { const x = key(a.name), y = key(b.name); return x[0] !== y[0] ? (x[0] < y[0] ? 1 : -1) : y[1] - x[1]; });
  return out;
}
async function withHeaders(list) {
  const out = [];
  for (const b of list) {
    let h = null;
    try { h = (await F.readHeader(path.join(BACKUP_DIR, b.name))).header; } catch (e) { swallowed("backups:header", e); }
    out.push({ name: b.name, bytes: b.bytes, created_at: h ? h.created_at : new Date(b.mtime).toISOString(),
      encrypted: h ? h.encrypted : null, key_kind: h && h.encrypted ? h.key_kind : null, app_version: h ? h.app_version : null, readable: !!h });
  }
  return out;
}
/** The full path of a listed backup, or null (a name must be one of the list). */
/**
 * The path of the backup a request names, or null. The name must match the
 * backup pattern (no folder part), and the path is built from the folder's own
 * entry, never from the request, then checked to sit inside BACKUP_DIR.
 */
function backupPath(name) {
  if (typeof name !== "string" || !BACKUP_NAME_RE.test(name)) return null;
  const entry = listBackups({ headers: false }).find((b) => b.name === name);
  if (!entry) return null;
  const root = path.resolve(BACKUP_DIR);
  const p = path.resolve(root, entry.name);
  return path.dirname(p) === root ? p : null;
}
function lastBackup() { return _json(_get(LAST_SETTING)); }
/** Whether the backup folder sits on the same disk as the data (it is lost with it). */
function sameDiskAsData() {
  let p = BACKUP_DIR;
  while (!fs.existsSync(p) && path.dirname(p) !== p) p = path.dirname(p);
  try { return fs.statSync(p).dev === fs.statSync(DATA_DIR).dev; }
  catch (e) { swallowed("backups:same-disk", e); return null; }
}

// ── Restore staging ──────────────────────────────────────────────────────────

const READY = path.join(RESTORE_DIR, "ready");
const MAIL_CHOICES = Object.freeze(["mark_sent", "resend"]);

function _versionTuple(v) { const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || "")); return m ? m.slice(1).map(Number) : null; }
function newerThanRunning(v) {
  const a = _versionTuple(v), b = _versionTuple(PLATFORM_VERSION);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] > b[i]; }
  return false;
}

/** The staged restore, or null: {staged_at, staged_by, backup_created_at, app_version, mail_choice, source}. */
function stagedRestore() {
  const raw = (() => { try { return fs.readFileSync(path.join(READY, "RESTORE.json"), "utf8"); } catch { return null; } })();
  const v = raw ? _json(raw) : null;
  return v ? { staged_at: v.staged_at, staged_by: v.staged_by, backup_created_at: v.backup_created_at, app_version: v.app_version, mail_choice: v.mail_choice, source: v.source } : null;
}

let _staging = false;
/**
 * Check `file` end to end and unpack it, not yet staged: resolves
 * {incoming, record}, which the caller hands to `commitStagedRestore` (after
 * asking the admin again, with no await between) or `discardCheckedRestore`.
 * `key` ({kind,text}) for a backup made elsewhere; null means this server's own
 * key or passphrase. Throws a BackupError.
 */
async function checkRestore({ file, key, mailChoice, by, source }) {
  if (!MAIL_CHOICES.includes(mailChoice)) throw new F.BackupError("restore_mail_choice_required", "Say what happens to email about everything that ended after this backup was made.");
  if (_staging) throw new F.BackupError("restore_busy", "Another restore is being checked.");
  _staging = true;
  const incoming = path.join(RESTORE_DIR, `.incoming-${process.pid}-${Date.now()}`);
  try {
    const { header } = await F.readHeader(file);
    if (newerThanRunning(header.app_version)) throw new F.BackupError("restore_newer_version", `This backup was made by version ${header.app_version}, newer than this server's ${PLATFORM_VERSION}. Update this server first.`);
    let useKey = key || null;
    if (header.encrypted && !useKey) {
      if (header.key_kind === "passphrase" && process.env.BACKUP_PASSPHRASE) useKey = { kind: "passphrase", text: process.env.BACKUP_PASSPHRASE };
      else if (header.key_kind === "server_key") { const k = _readKeyFile(); if (k) useKey = { kind: "server_key", text: k }; }
    }
    await fs.promises.mkdir(RESTORE_DIR, { recursive: true, mode: 0o700 });
    await F.verifyAndExtract(file, header.encrypted ? useKey : null, incoming);
    const record = { staged_at: now().toISOString(), staged_by: by, backup_created_at: header.created_at, app_version: header.app_version, mail_choice: mailChoice, source };
    fs.writeFileSync(path.join(incoming, "RESTORE.json"), JSON.stringify(record), { mode: 0o600 });
    return { incoming, record };
  } catch (e) {
    _staging = false;
    await fs.promises.rm(incoming, { recursive: true, force: true }).catch((err) => swallowed("backups:incoming-rm", err));
    throw e;
  }
}
/** Stage a checked restore for the next start (synchronous: the write itself). */
function commitStagedRestore(checked) {
  try {
    fs.rmSync(READY, { recursive: true, force: true });
    fs.renameSync(checked.incoming, READY);
    return checked.record;
  } finally { _staging = false; }
}
/** Throw a checked restore away (the admin may no longer stage it). */
function discardCheckedRestore(checked) {
  try { fs.rmSync(checked.incoming, { recursive: true, force: true }); }
  catch (e) { swallowed("backups:discard", e, { level: "warn" }); }
  finally { _staging = false; }
}
/** Drop the staged restore; true if there was one. */
function cancelStagedRestore() {
  if (!stagedRestore()) return false;
  fs.rmSync(READY, { recursive: true, force: true });
  return true;
}

// ── After a restore was applied (server.js, right after the database opened) ─

/**
 * Record a restore lib/restore-apply.js applied at this start and make its
 * email choice. Runs once (the note is removed). Returns the note or null.
 */
function finishAppliedRestore() {
  let note;
  try { note = _json(fs.readFileSync(APPLIED_NOTE, "utf8")); } catch (e) { if (e.code !== "ENOENT") swallowed("backups:applied-note", e, { level: "warn" }); return null; }
  if (!note) { fs.rmSync(APPLIED_NOTE, { force: true }); return null; }
  const at = now().toISOString();
  const { runTxnWithMirrorBuffer, recordSettingsEvent } = _audit();
  let reminders = null;
  runTxnWithMirrorBuffer(() => db.transaction(() => {
    if (note.mail_choice === "mark_sent") {
      // scripts/restore-mail.sh mark-sent, in one transaction: the floor only
      // moves forward, every start reminder already due counts as sent.
      reminders = db.prepare("UPDATE email_reminders SET sent=1 WHERE sent=0 AND send_at < ?").run(at).changes;
      const old = _get("restore_mail_floor_at");
      if (!old || old < at) _put("restore_mail_floor_at", at);
      recordSettingsEvent("restore_mail_floor_at", "updated", "system", { choice: "mark_sent", via: "in-app restore", from: old || null, to: _get("restore_mail_floor_at"), reminders_marked: reminders });
    } else {
      recordSettingsEvent("restore_mail_floor_at", "updated", "system", { choice: "resend", via: "in-app restore", to: _get("restore_mail_floor_at") });
    }
    recordSettingsEvent("backup", "backup_restore_applied", note.staged_by || "system", {
      backup_created_at: note.backup_created_at || null, backup_version: note.app_version || null,
      replaced: note.replaced || null, mail_choice: note.mail_choice, staged_at: note.staged_at || null, source: note.source || null,
    });
  }).immediate());
  fs.rmSync(APPLIED_NOTE, { force: true });
  log.warn({ backup_created_at: note.backup_created_at, replaced: note.replaced, mail_choice: note.mail_choice }, "Restored from a backup at start-up");
  return { ...note, reminders_marked: reminders };
}

// ── Schedule ─────────────────────────────────────────────────────────────────

/** What a start cut short left behind: a database copy mid-backup, a restore mid-check. */
function _clearLeftovers() {
  const sweep = (dir, re) => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { if (e.code !== "ENOENT") swallowed("backups:leftovers-list", e); return; }
    for (const n of names) if (re.test(n)) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
  };
  sweep(BACKUP_DIR, /^\.snapshot-\d+-\d+\.db$|^hackarena-.*\.habk\.part$/);
  sweep(RESTORE_DIR, /^\.incoming-\d+-\d+$/);
}

function startBackupSchedule({ isHealthy } = {}) {
  if (typeof isHealthy === "function") _isHealthy = isHealthy;
  try { _clearLeftovers(); } catch (e) { swallowed("backups:leftovers", e, { level: "warn" }); }
  if (process.env.NODE_ENV === "test" || BACKUP_INTERVAL_HOURS === 0 || _timer) return;
  const tick = () => {
    if (_stopped) return;
    if (!_isHealthy()) log.warn({}, "Scheduled backup waits: the database failed its start-up check");
    else runBackup({ reason: "scheduled" }).then((r) => { if (!r.ok && r.code !== "backup_running") log.warn({ code: r.code }, "Scheduled backup failed"); });
    _timer = setTimeout(tick, BACKUP_INTERVAL_HOURS * 3600_000);
    _timer.unref();
  };
  _timer = setTimeout(tick, BACKUP_FIRST_DELAY_MS);
  _timer.unref();
}
/** Stop the schedule and cancel a backup in flight (the shutdown drain waits for `backupsBusy`). */
function stopBackups() {
  _stopped = true;
  if (_timer) { clearTimeout(_timer); _timer = null; }
  if (_running) _running.abort.abort();
}

/** The facts the Settings card and About & health show (no path, no key). */
function backupOverview() {
  const list = listBackups({ headers: false });
  const k = keyStatus();
  return {
    encryption: k.mode, encryption_problem: k.reason || null, key_saved: k.mode === "server_key" ? !!k.saved : null,
    key_saved_at: k.saved ? k.saved.at : null,
    count: list.length, newest_at: list[0] ? new Date(list[0].mtime).toISOString() : null,
    last: lastBackup(), running: backupsBusy(),
    schedule: { interval_hours: BACKUP_INTERVAL_HOURS, keep: BACKUP_KEEP },
    folder: { custom: !!String(process.env.APP_BACKUP_DIR || "").trim(), same_disk_as_data: sameDiskAsData() },
    staged_restore: stagedRestore(),
  };
}

module.exports = {
  BACKUP_DIR, BACKUP_KEEP, BACKUP_INTERVAL_HOURS, KEY_PATH, RESTORE_DIR, APPLIED_NOTE, MAIL_CHOICES, BACKUP_NAME_RE,
  encryptionMode, keyStatus, revealKey, markKeySaved, keyFingerprint,
  runBackup, listBackups, withHeaders, backupPath, lastBackup, backupsBusy, newerThanRunning,
  checkRestore, commitStagedRestore, discardCheckedRestore, stagedRestore, cancelStagedRestore, finishAppliedRestore,
  startBackupSchedule, stopBackups, backupOverview,
};
