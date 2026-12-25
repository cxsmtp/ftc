"use strict";

// THE WATCHDOG'S OWN SUPPORT CASES (lib/watchdog.js `openCase`/`resolveCase`,
// wired in server.js). A problem still failing CASE_AFTER checks in a row opens
// a High-priority support case in the Support queue, so the support team has a
// record to work from and answer on, beside the superadmins' "needs attention"
// mail. The case has no requester (requester_id NULL: the only requests without
// one; a person's request always names its account, and goes with it), so it
// reaches the support team's queue alone, never a person's Get help list.
//
//   open     a new case, or, while the check's earlier case is still open (not
//            Completed or Declined), a note on that one: one case per check;
//   resolve  when the check passes again: a note saying so, and the case moves
//            to Completed if it is still New (nobody on the team has answered
//            or moved it); a case someone is working on is left to them.
//
// In email mode (Settings → Get help) the app keeps no requests, so nothing is
// opened (the superadmins' mail still goes). Every change is the support
// audit's orphaned event, actor `system`, `opened_by: "watchdog"`; the support
// team is mailed as for any new request or message.

const db = require("../db");
const S = require("./support");
const { recordOrphanedAuditEvent, runTxnWithMirrorBuffer } = require("./audit");
const { swallowed } = require("./best-effort");
const { trackDetachedSend } = require("./util");
const { mailSupportChange } = require("./support-mail");
const { formatEmailDate } = require("./time");

const OPENED_BY = "watchdog";
const ACTOR_NAME = "The server's watchdog";
const CLOSED = new Set(["completed", "declined"]);

// A case is read by people in many time zones: its times are UTC, said so.
function fmtWhen(iso) { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "earlier" : formatEmailDate(d, "UTC"); }

function _subject(info) { return `Watchdog: ${info.name} needs attention`.slice(0, S.SUBJECT_MAX); }

function _problemText(info) {
  return [
    `The watchdog's ${info.name.toLowerCase()} check has failed ${info.failures} times in a row${info.since ? `, since ${fmtWhen(info.since)}` : ""}.`,
    "",
    `What it found: ${info.problem}`,
    `What to do: ${info.advice}`,
    "",
    "The watchdog notes here when the check passes again, and closes this case then if nobody has answered or moved it.",
  ].join("\n").slice(0, S.MESSAGE_MAX);
}

function _mail(request, event, message) {
  trackDetachedSend(mailSupportChange(request, event, { fromTeam: false, actorId: null, message, actorName: ACTOR_NAME })
    .catch((e) => swallowed("support-watchdog:mail", e, { level: "warn" })));
}

/**
 * Open the check's case, or note on the one it still has open. Returns the
 * case's number, or null (email mode, or nothing could be written).
 */
function openWatchdogCase(check, code, info, existingId) {
  if (S.supportChannel(db).mode === "email") return null;
  const text = _problemText(info);
  let request = null, event = null;
  const txn = db.transaction(() => {
    const open = existingId ? S.getRequest(db, existingId) : null;
    if (open && open.requester_id == null && !CLOSED.has(open.status)) {
      const r = S.addMessage(db, open, { authorId: null, fromTeam: false, text });
      if (r.error) return;
      request = S.getRequest(db, open.id); event = "message";
      recordOrphanedAuditEvent("support", open.id, "support_message_added", "system", { kind: open.kind, from_team: false, opened_by: OPENED_BY, check, code });
      return;
    }
    request = S.insertRequest(db, { kind: "case", subject: _subject(info), priority: "high", text, requesterId: null });
    event = "created";
    recordOrphanedAuditEvent("support", request.id, "support_request_created", "system", { kind: "case", priority: "high", opened_by: OPENED_BY, check, code });
  });
  runTxnWithMirrorBuffer(() => txn.immediate());
  if (!request) return existingId || null;
  _mail(request, event, text);
  return request.id;
}

/** The check passes again: say so on its case, and close it if nobody touched it. */
function resolveWatchdogCase(caseId, check, code, info) {
  const text = `Working again: the watchdog's ${info.name.toLowerCase()} check passed ${fmtWhen(info.at)}.`;
  let request = null;
  const txn = db.transaction(() => {
    const r = S.getRequest(db, caseId);
    if (!r || r.requester_id != null || CLOSED.has(r.status)) return;
    const untouched = r.status === "new";
    if (S.addMessage(db, r, { authorId: null, fromTeam: false, text }).error) return;
    const after = S.getRequest(db, r.id);
    const closed = untouched && S.setStatus(db, after, "completed", null);
    recordOrphanedAuditEvent("support", r.id, "support_message_added", "system", { kind: r.kind, from_team: false, opened_by: OPENED_BY, check, code, ...(closed ? { status: { from: "new", to: "completed" } } : {}) });
    request = S.getRequest(db, r.id);
  });
  runTxnWithMirrorBuffer(() => txn.immediate());
  if (request) _mail(request, "message", text);
}

module.exports = { openWatchdogCase, resolveWatchdogCase, OPENED_BY, ACTOR_NAME };
