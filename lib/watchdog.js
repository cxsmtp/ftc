"use strict";
// THE SELF-HEALING WATCHDOG (owner request, 12 Dec 2026: "auto-recovery",
// measured against the owner's CxMissionZero app).
//
// Every WATCHDOG_EVERY_SECONDS (default 300) it runs six checks:
//
//   database  the database passed its boot checks and still takes a write;
//   mail      the mail server in use answered its last check (mail on only);
//   cxone     the default Checkmarx One key still signs in (only once one is
//             set; lib/connection-guard.js checkCxOne);
//   disk      the data and uploads volumes each have room left;
//   queues    no certificate, team-report or reminder mail is stuck waiting;
//   errors    the server answered fewer than ERROR_LIMIT 5xx responses in the
//             last ERROR_WINDOW_MS.
//
// A failed check is REPAIRED once per problem where a repair exists (mail:
// a fresh connection pool and a new check, then, still failing, the last mail
// server that passed is put back; cxone: the last key that passed is put back,
// unless Checkmarx One itself is down; both through lib/connection-guard.js,
// which tells every admin once; disk: the oldest rotated logs go;
// queues: each mail pass runs now), then checked again. What happens next is
// told to every active superadmin by email and recorded as an orphaned audit
// event (scope `system`, actor `system`, request-less background work):
//
//   fixed itself    a repair cleared it (`watchdog_repaired`; at most one mail
//                   per check every FIXED_MAIL_GAP_MS, every repair recorded);
//   needs attention it failed ATTENTION_AFTER checks in a row
//                   (`watchdog_problem`, one mail per problem);
//   working again   it passes after a "needs attention" (`watchdog_recovered`).
//
// A problem still failing CASE_AFTER checks in a row also OPENS A SUPPORT CASE
// (lib/support-watchdog.js, through `openCase`): one per problem, or a note on
// the case the check already has open. When the check passes again the case is
// told (`resolveCase`), and closed if nobody has touched it. In email mode
// (Settings → Get help) the app keeps no requests, so no case is opened.
//
// No VERSION is rolled back from here: the image's own rollback is podman's
// (`podman auto-update`). A connection setting is (above), never for a remote
// outage.
//
// The engine is pure (createWatchdog takes its checks, repairs, clock and
// writers), so a spec drives it in process; server.js wires the real checks
// (buildChecks) and holds the timer. Paused while maintenance mode is on: the
// operator has taken the server out of service on purpose.

const { swallowed } = require("./best-effort");

const CHECKS = Object.freeze(["database", "mail", "cxone", "disk", "queues", "errors"]);
const ATTENTION_AFTER = 2;
const CASE_AFTER = 3;
const FIXED_MAIL_GAP_MS = 6 * 60 * 60_000;
const ERROR_WINDOW_MS = 15 * 60_000;
const ERROR_LIMIT = 30;
const QUEUE_STUCK_MS = 60 * 60_000;
// The upload floor (lib/attachments.js ATTACHMENT_FREE_DISK_MIN_BYTES): below
// it every upload is refused, so it is where the server stops working.
const DISK_FLOOR_BYTES = 1024 * 1024 * 1024;
const DEFAULT_EVERY_SECONDS = 300;

function everySeconds(env = process.env) {
  const n = parseInt(env.WATCHDOG_EVERY_SECONDS, 10);
  return Number.isFinite(n) && n >= 30 ? n : DEFAULT_EVERY_SECONDS;
}

// ── The 5xx counter: the access hook calls noteServerError on every 5xx. ──
const _errorTimes = [];
function noteServerError(at = Date.now()) {
  _errorTimes.push(at);
  if (_errorTimes.length > ERROR_LIMIT * 20) _errorTimes.splice(0, _errorTimes.length - ERROR_LIMIT * 20);
}
function recentServerErrors(nowMs = Date.now()) {
  const from = nowMs - ERROR_WINDOW_MS;
  while (_errorTimes.length && _errorTimes[0] < from) _errorTimes.shift();
  return _errorTimes.length;
}
function _resetServerErrors() { _errorTimes.length = 0; }

// ── The words: one source for the email and the Settings card. ──
const NAMES = Object.freeze({
  database: "Database",
  mail: "Outgoing email",
  cxone: "Checkmarx One",
  disk: "Disk space",
  queues: "Background email",
  errors: "Server errors",
});
const PROBLEMS = Object.freeze({
  boot_check_failed: "The database failed its start-up check. The server is out of service until it is fixed.",
  write_failed: "The database refused a write.",
  smtp_failed: "The mail server did not answer its last check, so no email is going out.",
  cxone_failed: "The default Checkmarx One API key did not sign in, so new Checkmarx One accounts cannot be created.",
  low_space: "The server is running out of disk space. Uploads stop below 1 GB free.",
  stuck: "Certificates, team reports or reminders have been waiting over an hour to go out.",
  error_rate: "Many requests failed in the last 15 minutes.",
  check_failed: "The check itself could not run.",
});
const ADVICE = Object.freeze({
  boot_check_failed: "Restore the database from the latest backup (RESTORE.txt in the backup folder), then restart the server.",
  write_failed: "Check that the data volume is not full or read-only, then restart the server.",
  smtp_failed: "Open Settings → Email (SMTP) and send a test email. If it fails, check the mail server's address, port and password.",
  cxone_failed: "Open Settings → General → Default Checkmarx One and press Check now: the box under it says how to fix it.",
  low_space: "Free space on the server: delete old backups or rotated logs, or give the data volume more room.",
  stuck: "Check that email is working (Settings → Email (SMTP)). If it is, restart the server; the queue resumes where it stopped.",
  error_rate: "Open Audit → Raw logs and filter by level Error to see what is failing.",
  check_failed: "Restart the server. If it happens again, send the server logs to your maintainer.",
});
function describe(check, code) {
  return {
    name: NAMES[check] || check,
    problem: PROBLEMS[code] || PROBLEMS.check_failed,
    advice: ADVICE[code] || ADVICE.check_failed,
  };
}

// ── The engine ──
function _freshCheck() {
  return { ok: null, code: null, since: null, failures: 0, repair_tried: false, alerted: false, last_fixed_mail_at: null, repaired_at: null, skipped: null, checked_at: null, case_id: null, case_noted: false };
}

/**
 * @param {object} o
 *   checks   { name: async () => ({ok:true} | {ok:false, code, detail?} | {skip: reason}) }
 *   repairs  { name: async (code) => void }   (optional per check)
 *   notify   (kind, check, code, info) => void  kind: attention | fixed | recovered
 *   record   (eventType, details) => void
 *   now      () => Date
 *   load     () => object|null   save (state) => void
 *   paused   () => string|null   (a reason while the whole tick should not run)
 *   openCase    (check, code, info, existingCaseId) => caseId|null   (optional)
 *   resolveCase (caseId, check, code, info) => void                   (optional)
 */
function createWatchdog(o) {
  const now = o.now || (() => new Date());
  let state = { last_run_at: null, paused: null, checks: {} };
  try {
    const loaded = o.load ? o.load() : null;
    if (loaded && typeof loaded === "object" && loaded.checks && typeof loaded.checks === "object") {
      for (const c of CHECKS) if (loaded.checks[c] && typeof loaded.checks[c] === "object") state.checks[c] = { ..._freshCheck(), ...loaded.checks[c] };
      state.last_run_at = typeof loaded.last_run_at === "string" ? loaded.last_run_at : null;
    }
  } catch (e) { swallowed("watchdog:load", e, { level: "warn" }); /* a damaged state starts over: nothing is lost but an open alert */ }
  for (const c of CHECKS) if (!state.checks[c]) state.checks[c] = _freshCheck();

  let _running = null;

  async function _run(name, override) {
    if (override && Object.prototype.hasOwnProperty.call(override, name)) return override[name];
    try { return await o.checks[name](); }
    catch (e) { swallowed("watchdog:check", e, { level: "warn" }); return { ok: false, code: "check_failed" }; }
  }

  async function _tick(opts = {}) {
    const reason = o.paused ? o.paused() : null;
    const at = now().toISOString();
    if (reason) {
      state.paused = reason;
      state.last_run_at = at;
      _save();
      return status();
    }
    state.paused = null;
    for (const name of CHECKS) {
      const s = state.checks[name];
      let r = await _run(name, opts.override);
      s.checked_at = at;
      if (r && r.skip) {
        // Not applicable now (mail off, held queues): a problem it had is over.
        if (s.alerted) _recovered(name, s, at);
        Object.assign(s, _freshCheck(), { skipped: String(r.skip), checked_at: at, last_fixed_mail_at: s.last_fixed_mail_at });
        continue;
      }
      s.skipped = null;
      if (r && r.ok) {
        if (s.alerted) _recovered(name, s, at);
        Object.assign(s, { ok: true, code: null, since: null, failures: 0, repair_tried: false, alerted: false, case_id: null, case_noted: false });
        continue;
      }
      const code = (r && r.code) || "check_failed";
      if (s.ok !== false || s.code !== code) {
        // A new problem: its own repair, its own count. A case the check has
        // open stays its case: the new problem is noted on it.
        Object.assign(s, { code, since: at, failures: 0, repair_tried: false, alerted: false, case_noted: false });
      }
      s.ok = false;
      const repair = o.repairs && o.repairs[name];
      if (repair && !s.repair_tried) {
        s.repair_tried = true;
        // A simulated result (the test hook) gets a simulated repair: its
        // outcome is `afterRepair`, and the real one is never run.
        const simulated = opts.override && Object.prototype.hasOwnProperty.call(opts.override, name);
        if (!simulated) {
          try { await repair(code); } catch (e) { swallowed("watchdog:repair", e, { level: "warn" }); /* the re-check says how it went */ }
        }
        const again = await _run(name, opts.afterRepair);
        if (again && (again.ok || again.skip)) {
          s.repaired_at = at;
          _emit("watchdog_repaired", name, code);
          const last = s.last_fixed_mail_at ? Date.parse(s.last_fixed_mail_at) : 0;
          if (!(last && now().getTime() - last < FIXED_MAIL_GAP_MS)) {
            s.last_fixed_mail_at = at;
            _notify("fixed", name, code);
          }
          if (s.alerted) _recovered(name, s, at, { quiet: true });
          Object.assign(s, { ok: true, code: null, since: null, failures: 0, repair_tried: false, alerted: false, case_id: null, case_noted: false });
          continue;
        }
        r = again || r;
      }
      s.failures += 1;
      if (s.failures >= ATTENTION_AFTER && !s.alerted) {
        s.alerted = true;
        _emit("watchdog_problem", name, code, { failures: s.failures, since: s.since });
        _notify("attention", name, code);
      }
      if (s.failures >= CASE_AFTER && !s.case_noted && o.openCase) {
        s.case_noted = true;
        try {
          const id = o.openCase(name, code, { ...describe(name, code), since: s.since, failures: s.failures }, s.case_id || null);
          s.case_id = typeof id === "string" && id ? id : null;
        } catch (e) { swallowed("watchdog:open-case", e, { level: "warn" }); }
      }
    }
    state.last_run_at = at;
    _save();
    return status();
  }

  function _recovered(name, s, at, { quiet = false } = {}) {
    _emit("watchdog_recovered", name, s.code, { since: s.since });
    if (!quiet) _notify("recovered", name, s.code);
    if (s.case_id && o.resolveCase) {
      try { o.resolveCase(s.case_id, name, s.code, { ...describe(name, s.code), since: s.since, at }); }
      catch (e) { swallowed("watchdog:resolve-case", e, { level: "warn" }); }
    }
  }
  function _emit(type, check, code, extra = {}) {
    try { if (o.record) o.record(type, { check, code, ...extra }); } catch (e) { swallowed("watchdog:record", e); }
  }
  function _notify(kind, check, code) {
    try { if (o.notify) o.notify(kind, check, code, describe(check, code)); } catch (e) { swallowed("watchdog:notify", e, { level: "warn" }); }
  }
  function _save() { try { if (o.save) o.save(JSON.parse(JSON.stringify(state))); } catch (e) { swallowed("watchdog:save", e, { level: "warn" }); } }

  function tick(opts) {
    if (_running) return _running;
    _running = _tick(opts).finally(() => { _running = null; });
    return _running;
  }
  function busy() { return !!_running; }
  function reset() {
    state = { last_run_at: null, paused: null, checks: {} };
    for (const c of CHECKS) state.checks[c] = _freshCheck();
    _save();
  }

  // What the Settings card shows: each check's state in words, nothing raw.
  function status() {
    return {
      last_run_at: state.last_run_at,
      paused: state.paused,
      checks: CHECKS.map((name) => {
        const s = state.checks[name];
        const out = { check: name, name: NAMES[name], state: s.skipped ? "skipped" : s.ok === true ? "ok" : s.ok === false ? (s.alerted ? "attention" : "watching") : "unknown" };
        if (s.skipped) out.skipped = s.skipped;
        if (s.ok === false) { const d = describe(name, s.code); out.problem = d.problem; out.advice = d.advice; out.since = s.since; }
        if (s.repaired_at) out.repaired_at = s.repaired_at;
        if (s.case_id) out.case_id = s.case_id;
        return out;
      }),
    };
  }

  return { tick, busy, reset, status };
}

// ── The real checks, from what server.js hands over. ──
function buildChecks(d) {
  return {
    async database() {
      const h = d.instanceHealth();
      if (!h.integrity || !h.schema) return { ok: false, code: "boot_check_failed" };
      try { d.writeHeartbeat(); } catch (e) { swallowed("watchdog:heartbeat", e, { level: "warn" }); return { ok: false, code: "write_failed" }; }
      return { ok: true };
    },
    async mail() {
      if (!d.mailConfigured()) return { skip: "mail_off" };
      return d.smtpHealthy() === false ? { ok: false, code: "smtp_failed" } : { ok: true };
    },
    async cxone() {
      if (!d.checkCxOne) return { skip: "not_wired" };
      const st = await d.checkCxOne();
      if (st.state === "not_set") return { skip: "not_set" };
      return st.state === "failing" ? { ok: false, code: "cxone_failed" } : { ok: true };
    },
    async disk() {
      for (const dir of d.dirs()) {
        const free = d.freeBytes(dir);
        if (free != null && free < DISK_FLOOR_BYTES) return { ok: false, code: "low_space" };
      }
      return { ok: true };
    },
    async queues() {
      // Held work is not stuck: mail off, or an instance out of service (the
      // database check reports that one), holds every mail pass on purpose.
      if (!d.mailConfigured()) return { skip: "mail_off" };
      const h = d.instanceHealth();
      if (!h.integrity || !h.schema) return { skip: "held" };
      const before = new Date(d.now().getTime() - QUEUE_STUCK_MS).toISOString();
      return d.oldestOverdueBefore(before) ? { ok: false, code: "stuck" } : { ok: true };
    },
    async errors() {
      return recentServerErrors(d.now().getTime()) >= ERROR_LIMIT ? { ok: false, code: "error_rate" } : { ok: true };
    },
  };
}

module.exports = {
  CHECKS, ATTENTION_AFTER, CASE_AFTER, FIXED_MAIL_GAP_MS, ERROR_WINDOW_MS, ERROR_LIMIT, QUEUE_STUCK_MS, DISK_FLOOR_BYTES,
  DEFAULT_EVERY_SECONDS, everySeconds,
  noteServerError, recentServerErrors, _resetServerErrors,
  describe, createWatchdog, buildChecks,
};
