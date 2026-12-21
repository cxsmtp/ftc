"use strict";

// APPLY A STAGED RESTORE AT START-UP, BEFORE THE DATABASE OPENS.
//
// server.js calls `applyPendingRestore()` as its first act, before anything
// requires db.js (which opens hackathon.db at require time). Requires only fs,
// path and lib/data-dir.js. A restore staged in Settings (lib/backups.js
// `stageRestore`) sits, checked, in DATA_DIR/restore-pending/ready with its
// RESTORE.json. Applying it:
//   1. writes `APPLYING` (the name of the folder the current files go to), so a
//      start cut half way resumes the same moves rather than mixing two states;
//   2. per item (hackathon.db and its -wal/-shm, attachments/, .grading-secret,
//      .unsubscribe-secret): the current one moves to DATA_DIR/replaced-<time>/,
//      the backup's takes its place (renames on one volume); an item the backup
//      lacks (a secret) keeps no current copy either, so a restored database never
//      runs beside another installation's keys;
//   3. writes DATA_DIR/.restore-applied.json (lib/backups.js `finishAppliedRestore`
//      records it and makes the email choice once the database is open) and
//      removes the staged folder;
//   4. keeps the newest REPLACED_KEEP replaced-* folders, deleting older ones.
// A backup made by a version newer than this one is not applied (it stays
// staged; the log says why). Any other failure stops the start: half a restore
// must never serve.

const fs = require("fs");
const path = require("path");
const { requireDataDir } = require("./data-dir");

const REPLACED_KEEP = 3;
const ITEMS = Object.freeze(["hackathon.db", "hackathon.db-wal", "hackathon.db-shm", "attachments", ".grading-secret", ".unsubscribe-secret"]);
const REPLACED_RE = /^replaced-\d{8}T\d{6}Z$/;

function _readJson(p) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } }
function _ver(v) { const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || "")); return m ? m.slice(1).map(Number) : null; }
function _newer(a, b) {
  const x = _ver(a), y = _ver(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

/**
 * Apply the staged restore, if any. Returns null (nothing staged),
 * {applied:false, reason} or {applied:true, replaced}. `opts` for tests:
 * {dataDir, version, now}.
 */
function applyPendingRestore(opts = {}) {
  const DATA_DIR = opts.dataDir || requireDataDir();
  const version = opts.version || _readJson(path.join(__dirname, "..", "version.json"))?.version || null;
  const ready = path.join(DATA_DIR, "restore-pending", "ready");
  const rec = _readJson(path.join(ready, "RESTORE.json"));
  if (!rec) return null;
  if (_newer(rec.app_version, version)) {
    console.error(`Restore not applied: the staged backup was made by version ${rec.app_version}, newer than this server's ${version}. Update the server, or cancel the restore in Settings.`);
    return { applied: false, reason: "backup_newer_version" };
  }
  const journal = path.join(ready, "APPLYING");
  let replacedName = null;
  try { replacedName = fs.readFileSync(journal, "utf8").trim(); } catch { replacedName = null; }
  if (!replacedName || !REPLACED_RE.test(replacedName)) {
    const at = opts.now || new Date();
    replacedName = `replaced-${at.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}`;
    fs.writeFileSync(journal, replacedName, { mode: 0o600 });
  }
  const replaced = path.join(DATA_DIR, replacedName);
  fs.mkdirSync(replaced, { recursive: true, mode: 0o700 });
  for (const item of ITEMS) {
    const cur = path.join(DATA_DIR, item), old = path.join(replaced, item), incoming = path.join(ready, item);
    const curExists = fs.existsSync(cur);
    if (curExists && !fs.existsSync(old)) fs.renameSync(cur, old);
    else if (curExists && fs.existsSync(incoming)) {
      throw new Error(`Restore stopped: ${item} exists both in the data folder and in ${replacedName}. Nothing more was moved; check the data folder.`);
    }
    if (fs.existsSync(incoming)) fs.renameSync(incoming, cur);
  }
  fs.mkdirSync(path.join(DATA_DIR, "attachments"), { recursive: true, mode: 0o700 });
  const note = { staged_at: rec.staged_at || null, staged_by: rec.staged_by || null, backup_created_at: rec.backup_created_at || null,
    app_version: rec.app_version || null, mail_choice: rec.mail_choice === "mark_sent" ? "mark_sent" : "resend", source: rec.source || null, replaced: replacedName };
  fs.writeFileSync(path.join(DATA_DIR, ".restore-applied.json"), JSON.stringify(note), { mode: 0o600 });
  fs.rmSync(ready, { recursive: true, force: true });
  _pruneReplaced(DATA_DIR);
  console.log(`Restored from the backup made ${note.backup_created_at}; the files it replaced are in ${replacedName}.`);
  return { applied: true, replaced: replacedName };
}

function _pruneReplaced(DATA_DIR) {
  let names = [];
  try { names = fs.readdirSync(DATA_DIR).filter((n) => REPLACED_RE.test(n)).sort().reverse(); } catch { return; }
  for (const n of names.slice(REPLACED_KEEP)) {
    try { fs.rmSync(path.join(DATA_DIR, n), { recursive: true, force: true }); } catch (e) { console.error(`Could not remove the old ${n}: ${e.code || e.message}`); }
  }
}

module.exports = { applyPendingRestore, REPLACED_KEEP, ITEMS };
