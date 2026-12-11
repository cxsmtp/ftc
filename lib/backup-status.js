"use strict";

// THE BACKUPS THE APP CAN SEE (Settings → About & health).
//
// Backups are written OUTSIDE the app, by the host (deploy/podman/install.sh's
// backup before every start, or scripts/backup.sh), so the app sees them only
// where the operator mounts that folder into it, read-only, and names it in
// BACKUP_DIR (the Podman installer mounts /srv/<app>/backups at /app/backups).
// Each backup is a directory; a finished one holds BACKUP_COMPLETE, the last
// file either writer creates. The status says only coarse facts, never a path or
// a file name: how many there are, when the newest finished, whether it did, and
// (for the caller to give a superadmin only) its size. The size walk runs only
// when the caller asks for it (`withSize`: the route asks only for a superadmin,
// who alone is shown it), and the route reads through `backupStatusCached`: one
// answer per folder, kind and folder mtime is kept BACKUP_STATUS_TTL_MS (60 s),
// so a Settings page polled by several admins lists the folder once a minute,
// while a backup added or removed (the folder's mtime moves) is seen at once.

const fs = require("fs");
const path = require("path");
const { swallowed } = require("./best-effort");

const BACKUP_DIR = String(process.env.BACKUP_DIR || "").trim() || null;
// A newest backup's size is summed over at most this many entries; past it the
// size is a floor (`newest_size_exact: false`), so a backup holding many
// attachments cannot hold the request thread.
const SIZE_WALK_MAX = 20000;

function _walkSize(dir) {
  let bytes = 0, seen = 0, exact = true;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); }
    catch (e) { swallowed("backup-status:walk", e); exact = false; continue; }
    for (const e of ents) {
      if (++seen > SIZE_WALK_MAX) return { bytes, exact: false };
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) { try { bytes += fs.statSync(p).size; } catch (err) { swallowed("backup-status:stat", err); exact = false; } }
    }
  }
  return { bytes, exact };
}

/**
 * `{visible:false, reason}` (`not_configured`: no BACKUP_DIR; `unreadable`: it
 * cannot be listed) or `{visible:true, count, newest_at, newest_complete,
 * newest_size_mib, newest_size_exact}` (`newest_*` null when there is none).
 */
function backupStatus(dir = BACKUP_DIR, { withSize = true } = {}) {
  if (!dir) return { visible: false, reason: "not_configured" };
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) { swallowed("backup-status:list", e); return { visible: false, reason: "unreadable" }; }
  const backups = [];
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    // complete: true (finished), false (no marker: interrupted or still being
    // written), null (the backup cannot be looked into).
    let at = null, complete = false;
    try { at = fs.statSync(path.join(p, "BACKUP_COMPLETE")).mtimeMs; complete = true; }
    catch (err) {
      if (err.code !== "ENOENT") { complete = null; swallowed("backup-status:marker", err); }
      try { at = fs.statSync(p).mtimeMs; } catch (err2) { swallowed("backup-status:dir", err2); }
    }
    if (at !== null) backups.push({ p, at, complete });
  }
  backups.sort((a, b) => b.at - a.at);
  const newest = backups[0] || null;
  const size = newest && withSize ? _walkSize(newest.p) : null;
  return {
    visible: true,
    count: backups.length,
    newest_at: newest ? new Date(newest.at).toISOString() : null,
    newest_complete: newest ? newest.complete : null,
    newest_size_mib: size ? Math.round(size.bytes / (1024 * 1024) * 10) / 10 : null,
    newest_size_exact: size ? size.exact : null,
  };
}

const BACKUP_STATUS_TTL_MS = 60_000;
const _cache = new Map();   // `${withSize}|${dir}` -> { at, mtime, value }

/**
 * `backupStatus`, kept BACKUP_STATUS_TTL_MS per (folder, withSize) while the
 * folder's own mtime is unchanged. A folder that cannot be stat'ed is never
 * cached (its answer is read afresh). `now` is for tests.
 */
function backupStatusCached(dir = BACKUP_DIR, { withSize = false, now = Date.now() } = {}) {
  if (!dir) return backupStatus(dir, { withSize });
  let mtime = null;
  try { mtime = fs.statSync(dir).mtimeMs; } catch (e) { swallowed("backup-status:cache-stat", e); }
  const key = `${withSize ? 1 : 0}|${dir}`;
  const hit = _cache.get(key);
  if (mtime !== null && hit && hit.mtime === mtime && now - hit.at < BACKUP_STATUS_TTL_MS) return hit.value;
  const value = backupStatus(dir, { withSize });
  if (mtime !== null) {
    if (_cache.size >= 16 && !_cache.has(key)) _cache.delete(_cache.keys().next().value);
    _cache.set(key, { at: now, mtime, value });
  } else _cache.delete(key);
  return value;
}
function _resetBackupStatusCache() { _cache.clear(); }

module.exports = { backupStatus, backupStatusCached, _resetBackupStatusCache, BACKUP_DIR, SIZE_WALK_MAX, BACKUP_STATUS_TTL_MS };
