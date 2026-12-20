"use strict";
// CONNECTION SAFETY (v9.9.0, measured against the owner's CxMissionZero app):
// a changed connection that fails its check is replaced by the last one that
// passed, and every admin is told once.
//
// Two connections are guarded:
//
//   email  the mail server in force (lib/email.js effectiveSmtpConfig): a
//          relay saved in Settings, or the environment's;
//   cxone  the platform's default Checkmarx One API key (settings
//          `default_cxone_api_key`; an event's own key is not guarded).
//
// LAST KNOWN GOOD. Each time a check of a connection passes, what passed is
// remembered: for email the saved relay row (its password still encrypted) or
// "the environment's relay"; for Checkmarx One the key. Settings rows
// `smtp_last_good` and `default_cxone_last_good_key`, both on lib/log.js
// _REDACT_KEYS (the settings export and every log line redact them).
//
// ROLLBACK. When a check fails right after a superadmin changed the connection
// (a save in Settings, then "Check now" or the probe a save starts), or when the
// watchdog finds it failing and its own repair did not help, and the connection
// in force is NOT the last known good one, that one is put back:
//   • compare-and-set: the connection must still be the one that failed (a save
//     landing meanwhile wins, and is checked on its own);
//   • recorded as a `rolled_back` settings event by `system`, naming what was
//     replaced and what came back (host, port, security, sender; for a key only
//     its tenant), never a password, username or key;
//   • a NOTICE every admin holding `ops.alerts` sees once, on the alerts read
//     (`connection_notices`), with the "How to fix it" box of what failed.
// Never on a remote outage: a Checkmarx One answer of 429 or 5xx is its outage,
// not a bad key. Never back to a connection that cannot work: the environment's
// relay only while the environment names one.
//
// STATE. Email health is lib/email.js's own (smtpHealthy, smtpLastCheck with its
// `fix`); Checkmarx One's is kept here, in process (a restart reads "not checked
// yet" until the next check). Notices live in the settings row
// `connection_notices` (at most NOTICE_MAX, NOTICE_TTL_MS).
//
// Under NODE_ENV=test nothing runs by itself (no probe after a save): a spec
// asks through "Check now" (POST /api/admin/connections/check) or the test hook.

const crypto = require("crypto");
const db = require("../db");
const { swallowed } = require("./best-effort");
const { now } = require("./time");
const { explainCxOneError } = require("./troubleshoot");

const SMTP_LAST_GOOD_KEY = "smtp_last_good";
const CXONE_LAST_GOOD_KEY = "default_cxone_last_good_key";
const NOTICES_KEY = "connection_notices";
const NOTICE_MAX = 20;
const NOTICE_TTL_MS = 7 * 24 * 60 * 60_000;

function _get(key) { return db.prepare("SELECT value FROM settings WHERE key=?").get(key)?.value ?? null; }
function _put(key, value) { db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value); }
function _audit() { return require("./audit"); }
function _email() { return require("./email"); }
function _store() { return require("./smtp-settings"); }

// ── Email ────────────────────────────────────────────────────────────────────

/** What identifies a relay for "is it the same one": a saved row's fields, or the environment. */
function _smtpIdentity(row) {
  if (!row) return "environment";
  return JSON.stringify([String(row.host).toLowerCase(), Number(row.port), row.security, row.username || "", row.sender, row.password_enc || null]);
}
function _readSmtpLastGood() {
  const raw = _get(SMTP_LAST_GOOD_KEY);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw);
    if (v && v.source === "environment") return { source: "environment" };
    if (v && v.source === "app" && v.row && typeof v.row.host === "string") return { source: "app", row: v.row };
  } catch (e) { swallowed("connection-guard:read-smtp-last-good", e); }
  return null;
}
/** The stored row in force, or null when the environment's relay is in force. */
function _smtpRowInForce() {
  const cfg = _email().effectiveSmtpConfig();
  if (!cfg) return { none: true };
  if (cfg.source === "app" && cfg.saved) return { row: cfg.saved, cfg };
  return { row: null, cfg };
}
function _relayWords(row, cfg) {
  const r = row || cfg || {};
  return { source: row ? "app" : "environment", host: r.host || null, port: Number(r.port) || null, security: r.security || null, sender: r.sender || null };
}

/** A check of the relay in force passed: remember it as the last known good one. */
function rememberGoodSmtp() {
  const cur = _smtpRowInForce();
  if (cur.none) return false;
  const lkg = _readSmtpLastGood();
  if (lkg && _smtpIdentity(lkg.source === "app" ? lkg.row : null) === _smtpIdentity(cur.row)) return false;
  const value = cur.row
    ? { source: "app", row: { host: cur.row.host, port: cur.row.port, security: cur.row.security, username: cur.row.username || "", sender: cur.row.sender, password_enc: cur.row.password_enc || null } }
    : { source: "environment" };
  value.at = now().toISOString();
  _put(SMTP_LAST_GOOD_KEY, JSON.stringify(value));
  return true;
}

/**
 * Put the last known good relay back, if the one in force is not it. Returns
 * `{rolled_back:true, to}` or `{rolled_back:false, why}`.
 */
function rollBackSmtp(reason, fix, ctx = {}) {
  const lkg = _readSmtpLastGood();
  if (!lkg) return { rolled_back: false, why: "no_last_good" };
  const cur = _smtpRowInForce();
  if (cur.none) return { rolled_back: false, why: "mail_off" };
  const lkgRow = lkg.source === "app" ? lkg.row : null;
  if (_smtpIdentity(lkgRow) === _smtpIdentity(cur.row)) return { rolled_back: false, why: "already_last_good" };
  if (!lkgRow && !cur.cfg.environment_relay) return { rolled_back: false, why: "environment_missing" };
  const store = _store();
  const version = store.storedSmtpVersion(db);
  const from = _relayWords(cur.row, cur.cfg);
  const to = lkgRow ? _relayWords(lkgRow, null) : { source: "environment", host: null, port: null, security: null, sender: null };
  const { recordSettingsEvent, runTxnWithMirrorBuffer } = _audit();
  const txn = db.transaction(() => {
    // Compare-and-set: a save that landed since the check is not ours to undo.
    if (store.storedSmtpVersion(db) !== version) return false;
    if (lkgRow) store.writeStoredSmtp(db, lkgRow, lkgRow.password_enc || null, now().toISOString());
    else store.clearStoredSmtp(db);
    recordSettingsEvent("smtp", "rolled_back", "system", { reason, from, to, code: fix ? fix.code : null, ...ctx });
    _pushNotice({ topic: "email", reason, from, to, fix: fix || null });
    return true;
  });
  const done = runTxnWithMirrorBuffer(() => txn());
  if (!done) return { rolled_back: false, why: "changed_meanwhile" };
  _email().reloadSmtpTransport("rolled_back");
  return { rolled_back: true, to };
}

// lib/email.js tells every probe of the relay in force: a pass is remembered.
function _onSmtpProbe({ ok }) {
  if (ok) rememberGoodSmtp();
}

/**
 * "Check now" for email: probe the relay in force and answer its status. With
 * `afterChange` (the check that follows a save), a failure rolls back to the
 * last known good relay (`rolled_back`, `failed_fix` on the answer) and the
 * relay that came back is checked at once. One after-change check at a time:
 * the save's own and Settings' "checking the new server" share it.
 */
let _smtpChangeCheck = null;
function checkSmtp({ afterChange = false, ctx = {}, recheck = null } = {}) {
  if (afterChange && _smtpChangeCheck) return _smtpChangeCheck;
  const p = _checkSmtp(afterChange, ctx, recheck);
  if (!afterChange) return p;
  _smtpChangeCheck = p.finally(() => { _smtpChangeCheck = null; });
  return _smtpChangeCheck;
}
async function _checkSmtp(afterChange, ctx, recheck) {
  const e = _email();
  if (!e.mailConfigured()) return smtpStatus();
  const ok = await e.probeSmtpNow(afterChange ? "check_after_save" : "check_now");
  const out = smtpStatus();
  // `recheck` (the route's adminAuthzDenied, re-asked after the await): an
  // admin who lost the right meanwhile rolls nothing back.
  if (ok === false && afterChange && !(recheck && !recheck())) {
    const last = e.smtpLastCheck();
    const rb = rollBackSmtp("check_after_save", last && last.fix, ctx);
    if (rb.rolled_back) {
      await e.probeSmtpNow("rolled_back");
      return { ...smtpStatus(), rolled_back: true, failed_fix: last && last.fix };
    }
  }
  return out;
}
/** A save changed the relay: check it in the background (never under test). */
function afterSmtpChange(ctx = {}) {
  if (process.env.NODE_ENV === "test") return;
  checkSmtp({ afterChange: true, ctx }).catch((err) => swallowed("connection-guard:after-smtp-change", err, { level: "warn" }));
}

/** The email chip: off | ok | failing | unknown, its time and, failing, its fix. */
function smtpStatus() {
  const e = _email();
  if (!e.mailConfigured()) return { state: "off", checked_at: null };
  const h = e.smtpHealthy();
  const last = e.smtpLastCheck();
  const out = { state: h === true ? "ok" : h === false ? "failing" : "unknown", checked_at: last ? last.at : null };
  if (h === false && last && last.fix) out.fix = last.fix;
  return out;
}

// ── Checkmarx One ────────────────────────────────────────────────────────────

let _cx = { state: "unknown", checked_at: null, fix: null, key_fp: null };
function _fp(key) { return key ? crypto.createHash("sha256").update(key).digest("hex").slice(0, 16) : null; }

async function _realTokenCheck(cfg) {
  const { fetchWithTimeout } = require("./http");
  const { _tokenUrl } = require("./cxone");
  try {
    const resp = await fetchWithTimeout(_tokenUrl(cfg), {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", client_id: "ast-app", refresh_token: cfg.apiKey }),
    });
    // The body is never read beyond draining: the token is not needed.
    try { await resp.text(); } catch (e) { swallowed("connection-guard:drain", e); }
    return { status: resp.status };
  } catch (e) {
    return { error: (e && (e.code || (e.cause && e.cause.code) || e.name)) || "ERROR" };
  }
}

/**
 * Check the default Checkmarx One key now: `{state, checked_at, fix?}`. A pass
 * remembers the key; a fail after a change (`afterChange`) or from the watchdog
 * (`repair`) rolls back to the last known good key, unless it is Checkmarx
 * One's own outage. `tokenCheck(cfg)` (tests) answers `{status}` or `{error}`.
 */
let _cxChangeCheck = null;
function checkCxOne(opts = {}) {
  if (opts.afterChange && _cxChangeCheck && !opts.tokenCheck) return _cxChangeCheck;
  const p = _checkCxOne(opts);
  if (!opts.afterChange) return p;
  _cxChangeCheck = p.finally(() => { _cxChangeCheck = null; });
  return _cxChangeCheck;
}
/** A save changed the default key: check it in the background (never under test). */
function afterCxOneChange(ctx = {}) {
  if (process.env.NODE_ENV === "test") return;
  checkCxOne({ afterChange: true, ctx }).catch((err) => swallowed("connection-guard:after-cxone-change", err, { level: "warn" }));
}
async function _checkCxOne({ afterChange = false, repair = false, tokenCheck, ctx = {}, recheck = null } = {}) {
  const { decodeCxOneApiKey } = require("./cxone");
  const key = _get("default_cxone_api_key") || "";
  const at = now().toISOString();
  if (!key) { _cx = { state: "not_set", checked_at: at, fix: null, key_fp: null }; return cxoneStatus(); }
  const cfg = decodeCxOneApiKey(key);
  let r;
  if (!cfg) r = { invalid: true };
  else r = await (tokenCheck || _realTokenCheck)(cfg);
  // The key changed while the request was out: this answer is about another key.
  if ((_get("default_cxone_api_key") || "") !== key) return cxoneStatus();
  if (r && r.status >= 200 && r.status < 300) {
    _cx = { state: "ok", checked_at: at, fix: null, key_fp: _fp(key) };
    if (_get(CXONE_LAST_GOOD_KEY) !== key) _put(CXONE_LAST_GOOD_KEY, key);
    return cxoneStatus();
  }
  const fix = explainCxOneError(r || {}, cfg || {});
  _cx = { state: "failing", checked_at: at, fix, key_fp: _fp(key) };
  const out = cxoneStatus();
  if ((afterChange || repair) && fix.code !== "service_busy" && !(recheck && !recheck())) {
    const rb = rollBackCxOne(afterChange ? "check_after_save" : "watchdog", fix, key, ctx);
    if (rb.rolled_back) out.rolled_back = true;
  }
  return out;
}

function rollBackCxOne(reason, fix, failedKey, ctx = {}) {
  const lkg = _get(CXONE_LAST_GOOD_KEY);
  if (!lkg) return { rolled_back: false, why: "no_last_good" };
  const { decodeCxOneApiKey } = require("./cxone");
  const { recordSettingsEvent, runTxnWithMirrorBuffer } = _audit();
  const txn = db.transaction(() => {
    const cur = _get("default_cxone_api_key") || "";
    if (cur !== failedKey || cur === lkg) return false;
    _put("default_cxone_api_key", lkg);
    const from = { tenant: decodeCxOneApiKey(cur)?.tenant || null };
    const to = { tenant: decodeCxOneApiKey(lkg)?.tenant || null };
    recordSettingsEvent("default_cxone", "rolled_back", "system", { reason, from, to, code: fix ? fix.code : null, ...ctx });
    _pushNotice({ topic: "cxone", reason, from, to, fix: fix || null });
    return true;
  });
  if (!runTxnWithMirrorBuffer(() => txn())) return { rolled_back: false, why: "changed_meanwhile" };
  // The key that came back passed before; it is "not checked yet" until asked.
  _cx = { state: "unknown", checked_at: null, fix: null, key_fp: _fp(lkg) };
  return { rolled_back: true };
}

function cxoneStatus() {
  const key = _get("default_cxone_api_key") || "";
  if (!key) return { state: "not_set", checked_at: _cx.state === "not_set" ? _cx.checked_at : null };
  // A state about another key (changed since, by a save or a rollback) is not this one's.
  if (_cx.key_fp !== _fp(key)) return { state: "unknown", checked_at: null };
  const out = { state: _cx.state === "not_set" ? "unknown" : _cx.state, checked_at: _cx.checked_at };
  if (_cx.state === "failing" && _cx.fix) out.fix = _cx.fix;
  return out;
}

// ── Notices ──────────────────────────────────────────────────────────────────

function _readNotices() {
  const raw = _get(NOTICES_KEY);
  if (!raw) return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; }
  catch (e) { swallowed("connection-guard:read-notices", e); return []; }
}
function _pushNotice(n) {
  const cutoff = now().getTime() - NOTICE_TTL_MS;
  const list = _readNotices().filter(x => x && Date.parse(x.at) > cutoff);
  list.push({ id: crypto.randomBytes(8).toString("hex"), at: now().toISOString(), seen_by: [], ...n });
  _put(NOTICES_KEY, JSON.stringify(list.slice(-NOTICE_MAX)));
}
/** The notices this admin has not dismissed, newest first (no `seen_by`). */
function noticesFor(actorKey) {
  const cutoff = now().getTime() - NOTICE_TTL_MS;
  return _readNotices()
    .filter(x => x && Date.parse(x.at) > cutoff && !(Array.isArray(x.seen_by) && x.seen_by.includes(actorKey)))
    .map(({ seen_by, ...rest }) => rest)
    .reverse();
}
/** Dismiss one notice for this admin only. False when there is no such notice. */
function markNoticeSeen(id, actorKey) {
  const list = _readNotices();
  const n = list.find(x => x && x.id === id);
  if (!n) return false;
  if (!Array.isArray(n.seen_by)) n.seen_by = [];
  if (!n.seen_by.includes(actorKey)) { n.seen_by.push(actorKey); _put(NOTICES_KEY, JSON.stringify(list)); }
  return true;
}

/** Who dismisses a notice: the signed-in account, or the built-in superadmin. */
function actorKey(req) {
  const s = req && req.session;
  if (s && s.userId) return `u:${s.userId}`;
  return "builtin";
}

/**
 * The alerts read's share: each connection's state and, for a reader of
 * Settings, its "How to fix it" box; the notices this admin has not dismissed
 * (what was replaced and what came back only for a reader of Settings).
 */
function alertsView({ canReadSettings, actorKey: who }) {
  const strip = (st) => { if (canReadSettings) return st; const { fix, ...rest } = st; return rest; };
  const notices = noticesFor(who).map(n => canReadSettings ? n : { id: n.id, at: n.at, topic: n.topic });
  return { connections: { email: strip(smtpStatus()), cxone: strip(cxoneStatus()) }, connection_notices: notices };
}

// ── Wiring ───────────────────────────────────────────────────────────────────

let _installed = false;
function install() {
  if (_installed) return;
  _installed = true;
  _email().onSmtpProbe(_onSmtpProbe);
}

function _resetForTest() { _cx = { state: "unknown", checked_at: null, fix: null, key_fp: null }; }

module.exports = {
  SMTP_LAST_GOOD_KEY, CXONE_LAST_GOOD_KEY, NOTICES_KEY, NOTICE_MAX, NOTICE_TTL_MS,
  install, rememberGoodSmtp, rollBackSmtp, smtpStatus, checkSmtp, afterSmtpChange,
  checkCxOne, afterCxOneChange, rollBackCxOne, cxoneStatus,
  noticesFor, markNoticeSeen, actorKey, alertsView, _resetForTest,
};
