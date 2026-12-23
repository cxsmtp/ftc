"use strict";

// SETTINGS → BACKUPS (v9.10.0; lib/backups.js, lib/backup-format.js,
// lib/restore-apply.js).
//
//   GET    /api/admin/backups                       the overview and the list (settings.view)
//   POST   /api/admin/backups                       make one now (ops.backup)
//   GET    /api/admin/backups/:name/download        download one (ops.backup; recorded)
//   POST   /api/admin/backups/key/reveal            show this server's backup key (ops.backup; recorded)
//   POST   /api/admin/backups/key/saved             "I have saved it": {fingerprint} (ops.backup)
//   POST   /api/admin/backups/restore               stage a restore from an uploaded file:
//                                                   multipart `file`, `key` (for a backup made
//                                                   elsewhere), `mail_choice`, `confirm`
//                                                   (ops.backup)
//   POST   /api/admin/backups/:name/restore         stage a restore from a listed backup:
//                                                   {mail_choice, confirm} (ops.backup)
//   DELETE /api/admin/backups/restore               cancel the staged restore (ops.backup)
//
// ops.backup is not grantable: a superadmin's alone. Every act is a settings
// event `backup` with the request's context; the key is never in a record or a
// log line (only its fingerprint). A staged restore applies at the next start;
// the answer says whether this server can be restarted from Settings.

const { requireAdmin, requirePermission, csrfProtection, rateLimit, adminAuthzDenied, destructiveAdminLimit } = require("../lib/middleware");
const { getAdminIdentity, recordSettingsEvent, runTxnWithMirrorBuffer, reqContext } = require("../lib/audit");
const { boundedMulter, declaredLengthGate } = require("../lib/multipart");
const path = require("path");
const { cleanupUpload, UPLOADS_DIR } = require("../lib/http");
const { restartSupervisor } = require("../lib/recovery");
const B = require("../lib/backups");
const F = require("../lib/backup-format");

const RESTORE_UPLOAD_MAX_BYTES = (() => {
  const n = Number.parseInt(String(process.env.RESTORE_UPLOAD_MAX_MB || ""), 10);
  return (Number.isFinite(n) && n >= 1 && n <= 65536 ? n : 4096) * 1024 * 1024;
})();
const RESTORE_LIMITS = { fileSize: RESTORE_UPLOAD_MAX_BYTES, files: 1, fields: 3, fieldSize: 1024, fieldNameSize: 32, parts: 4, fieldNestingDepth: 0 };
const restoreUpload = boundedMulter({ dest: UPLOADS_DIR, limits: RESTORE_LIMITS });
const MANUAL_WAIT_MS = 15_000;

function _record(req, type, details) {
  runTxnWithMirrorBuffer(() => recordSettingsEvent("backup", type, getAdminIdentity(req), { ...details, ...reqContext(req) }));
}
function _refuse(res, e) {
  if (e instanceof F.BackupError) {
    const status = ["backup_key_wrong", "backup_key_required", "backup_key_kind", "backup_key_malformed", "backup_passphrase_short", "restore_mail_choice_required", "backup_not_a_backup", "backup_damaged", "backup_format_unknown", "backup_no_database"].includes(e.code) ? 400 : 409;
    return res.status(status).json({ error: e.message, code: e.code });
  }
  throw e;
}
function _restartWords() {
  const supervisor = restartSupervisor();
  return { supported: supervisor !== null };
}
// What the uploaded or listed backup is to be opened with: the text typed, as
// the kind of key the backup's header names (the header decides, so a
// passphrase that looks like a key is never misread).
async function _keyFor(file, text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const { header } = await F.readHeader(file);
  return header.encrypted ? { kind: header.key_kind, text: header.key_kind === "passphrase" ? text : text.trim() } : null;
}

module.exports = function register(app) {
  const readLimit = rateLimit(60_000, 60, "backups-read");
  const keyLimit = rateLimit(60_000, 10, "backups-key");

  app.get("/api/admin/backups", requireAdmin, requirePermission("settings.view"), readLimit, async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json({ ...B.backupOverview(), backups: await B.withHeaders(B.listBackups()), restart: _restartWords(),
      restore_upload_max_mb: Math.round(RESTORE_UPLOAD_MAX_BYTES / (1024 * 1024)) });
  });

  app.post("/api/admin/backups", requireAdmin, requirePermission("ops.backup"), destructiveAdminLimit, csrfProtection, async (req, res) => {
    if (B.backupsBusy()) return res.status(409).json({ error: "A backup is already being made.", code: "backup_running" });
    const p = B.runBackup({ reason: "manual", by: getAdminIdentity(req), ctx: reqContext(req),
      recheck: () => adminAuthzDenied(req, { perm: "ops.backup" }) });
    const out = await Promise.race([p, new Promise((r) => setTimeout(() => r(null), MANUAL_WAIT_MS).unref())]);
    if (!out) return res.status(202).json({ running: true });
    if (!out.ok) return res.status(out.code === "backup_running" ? 409 : 500).json({ error: out.error, code: out.code });
    res.json(out);
  });

  app.get("/api/admin/backups/:name/download", requireAdmin, requirePermission("ops.backup"), readLimit, (req, res) => {
    const file = B.backupPath(req.params.name);
    if (!file) return res.status(404).json({ error: "No such backup.", code: "backup_not_found" });
    const name = path.basename(file);
    _record(req, "backup_downloaded", { name });
    res.set("Cache-Control", "private, no-store");
    res.download(file, name, { headers: { "Content-Type": "application/octet-stream" } });
  });

  app.post("/api/admin/backups/key/reveal", requireAdmin, requirePermission("ops.backup"), keyLimit, csrfProtection, (req, res) => {
    if (req.session?.impersonator) return res.status(403).json({ error: "The backup key is not shown while viewing as someone else.", code: "impersonation_refused" });
    let key;
    try { key = B.revealKey(); } catch (e) { return _refuse(res, e); }
    const fingerprint = B.keyFingerprint(key);
    _record(req, "backup_key_viewed", { fingerprint });
    res.set("Cache-Control", "no-store");
    res.json({ key, fingerprint });
  });

  app.post("/api/admin/backups/key/saved", requireAdmin, requirePermission("ops.backup"), keyLimit, csrfProtection, (req, res) => {
    const fp = req.body?.fingerprint;
    if (typeof fp !== "string" || !/^[0-9a-f]{16}$/.test(fp)) return res.status(400).json({ error: "Send the fingerprint of the key you saved.", code: "backup_key_fingerprint_required" });
    if (!B.markKeySaved(fp, getAdminIdentity(req))) return res.status(409).json({ error: "That is not the key in use now. Show the key again and save that one.", code: "backup_key_changed" });
    _record(req, "backup_key_saved", { fingerprint: fp });
    res.json({ ok: true, ...B.keyStatus() });
  });

  // The check (`_check`) awaits; the staging is one synchronous rename, made in
  // each handler right after it asks the admin again (adminAuthzDenied), with no
  // await between.
  async function _check(req, res, { file, keyText, source }) {
    if (req.body?.confirm !== "restore") { res.status(400).json({ error: 'To restore, send confirm: "restore".', code: "restore_confirm_required" }); return null; }
    // The choice is taken from the server's own list, never the request's text.
    const mailChoice = B.MAIL_CHOICES.find((c) => c === req.body?.mail_choice);
    if (!mailChoice) {
      res.status(400).json({ code: "restore_mail_choice_required",
        error: "Say what happens to email about everything that ended after this backup was made: mail_choice mark_sent or resend." });
      return null;
    }
    try {
      const key = await _keyFor(file, keyText);
      return await B.checkRestore({ file, key, mailChoice, by: getAdminIdentity(req), source });
    } catch (e) {
      if (e instanceof F.BackupError) _record(req, "backup_restore_refused", { code: e.code, source });
      _refuse(res, e);
      return null;
    }
  }
  function _staged(req, res, checked, source) {
    const record = checked.record;
    _record(req, "backup_restore_staged", { backup_created_at: record.backup_created_at, backup_version: record.app_version, mail_choice: record.mail_choice, source });
    res.json({ staged: record, restart: _restartWords() });
  }

  app.post("/api/admin/backups/restore", requireAdmin, requirePermission("ops.backup"), destructiveAdminLimit, csrfProtection,
    declaredLengthGate(RESTORE_LIMITS, `A backup to restore can be at most ${Math.round(RESTORE_UPLOAD_MAX_BYTES / (1024 * 1024))} MB (RESTORE_UPLOAD_MAX_MB).`),
    restoreUpload.single("file"),
    async (req, res) => {
      try {
        if (!req.file) return res.status(400).json({ error: "Choose a backup file (.habk) to restore.", code: "restore_file_required" });
        if (req.body?.key !== undefined && typeof req.body.key !== "string") return res.status(400).json({ error: "key must be text.", code: "restore_key_invalid" });
        // multer names the file (32 hex characters) in the uploads folder; the
        // path is rebuilt from that name, never taken whole from the request.
        const stored = /^[0-9a-f]{32}$/.exec(String(req.file.filename || ""));
        if (!stored) return res.status(400).json({ error: "The upload could not be read.", code: "restore_file_required" });
        const upload = path.join(path.resolve(UPLOADS_DIR), stored[0]);
        const checked = await _check(req, res, { file: upload, keyText: req.body?.key, source: "upload" });
        if (!checked) return undefined;
        const denied = adminAuthzDenied(req, { perm: "ops.backup" });
        if (denied) { B.discardCheckedRestore(checked); return res.status(denied.status).json({ error: denied.error, code: denied.code }); }
        B.commitStagedRestore(checked);
        _staged(req, res, checked, "upload");
      } finally { cleanupUpload(req); }
      return undefined;
    });

  app.post("/api/admin/backups/:name/restore", requireAdmin, requirePermission("ops.backup"), destructiveAdminLimit, csrfProtection, async (req, res) => {
    const file = B.backupPath(req.params.name);
    if (!file) return res.status(404).json({ error: "No such backup.", code: "backup_not_found" });
    // The record names the backup by the server's own file, not the request's text.
    const source = path.basename(file);
    const checked = await _check(req, res, { file, keyText: null, source });
    if (!checked) return undefined;
    const denied = adminAuthzDenied(req, { perm: "ops.backup" });
    if (denied) { B.discardCheckedRestore(checked); return res.status(denied.status).json({ error: denied.error, code: denied.code }); }
    B.commitStagedRestore(checked);
    _staged(req, res, checked, source);
    return undefined;
  });

  app.delete("/api/admin/backups/restore", requireAdmin, requirePermission("ops.backup"), destructiveAdminLimit, csrfProtection, (req, res) => {
    const was = B.stagedRestore();
    if (!B.cancelStagedRestore()) return res.status(404).json({ error: "No restore is waiting.", code: "restore_not_staged" });
    _record(req, "backup_restore_cancelled", { backup_created_at: was?.backup_created_at || null });
    res.json({ ok: true });
  });
};

module.exports.RESTORE_UPLOAD_MAX_BYTES = RESTORE_UPLOAD_MAX_BYTES;
