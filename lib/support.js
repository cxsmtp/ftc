"use strict";

// GET HELP — the data half of support cases and enhancement requests
// (routes/support.js serves it; tables in db.js).
//
// Anyone signed in to an account raises a request from "Get help": a SUPPORT
// CASE (something is wrong; numbered SUP-0001…, with a priority) or an
// ENHANCEMENT (an idea; numbered ENH-0001…, no priority). The SUPPORT TEAM —
// every account whose role holds `support.manage` (lib/rbac.js; built-in admin
// and superadmin) — sees every request, answers it and moves its status. Anyone
// else sees only their own requests: any other request answers the same "No
// such request" as one that does not exist, so an id says nothing.
//
// Statuses: new → in_progress → waiting (for the requester's reply) →
// completed | declined. A requester's reply moves `waiting` back to
// `in_progress`, and `completed`/`declined` back to `new` (they are reopening
// it); the team sets any status. Every change is kept in
// `support_status_history`.
//
// Text is PLAIN text (no markup), stored as typed less carriage returns, and
// drawn escaped everywhere. A subject is one line; a message may hold line
// breaks and tabs but no other control character.
//
// Limits (the gold standard's): a subject is at most SUBJECT_MAX characters, a
// message MESSAGE_MAX, a request holds at most MAX_MESSAGES messages, and one
// person raises at most MAX_PER_HOUR requests an hour.

const { now } = require("./time");

const KINDS = Object.freeze({
  case: Object.freeze({ prefix: "SUP", label: "Support case" }),
  enhancement: Object.freeze({ prefix: "ENH", label: "Enhancement" }),
});
const PRIORITIES = Object.freeze(["low", "normal", "high", "urgent"]);
const PRIORITY_LABELS = Object.freeze({ low: "Low", normal: "Normal", high: "High", urgent: "Urgent" });
const STATUSES = Object.freeze(["new", "in_progress", "waiting", "completed", "declined"]);
const STATUS_LABELS = Object.freeze({
  new: "New", in_progress: "In progress", waiting: "Waiting for reply", completed: "Completed", declined: "Declined",
});
const SUBJECT_MAX = 200;
const MESSAGE_MAX = 10000;
const MAX_MESSAGES = 500;
const MAX_PER_HOUR = 20;
// 10000 → "10,000" (no locale formatter in lib/: the zone-formatter scanner).
const _thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const ID_RE = /^(SUP|ENH)-\d{4,}$/;

// A subject: one line, no control character at all. A message: line breaks and
// tabs allowed, no other C0 control, DEL or C1 control.
const _SUBJECT_BAD = /[\u0000-\u001f\u007f-\u009f]/;
const _MESSAGE_BAD = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** The subject as sent: { error, code } or { subject } trimmed. */
function validateSubject(v) {
  if (typeof v !== "string" || !v.trim()) return { error: "Give your request a short title.", code: "support_subject_required" };
  const subject = v.trim();
  if (subject.length > SUBJECT_MAX) return { error: `A title is at most ${SUBJECT_MAX} characters.`, code: "support_subject_too_long" };
  if (_SUBJECT_BAD.test(subject)) return { error: "A title is one line and cannot contain control characters.", code: "support_subject_invalid" };
  return { subject };
}

/** A message as sent: { error, code } or { text } (carriage returns dropped, ends trimmed). */
function validateMessage(v) {
  if (typeof v !== "string") return { error: "Write a message.", code: "support_message_required" };
  const text = v.replace(/\r\n?/g, "\n").trim();
  if (!text) return { error: "Write a message.", code: "support_message_required" };
  if (text.length > MESSAGE_MAX) return { error: `A message is at most ${_thousands(MESSAGE_MAX)} characters.`, code: "support_message_too_long" };
  if (_MESSAGE_BAD.test(text)) return { error: "A message cannot contain control characters other than line breaks and tabs.", code: "support_message_invalid" };
  return { text };
}

/** The kind and priority as sent: { error, code } or { kind, priority } (null for an enhancement). */
function validateKind(kind, priority) {
  if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(KINDS, kind)) {
    return { error: "Choose a support case or an enhancement.", code: "support_kind_invalid" };
  }
  if (kind === "enhancement") {
    if (priority !== undefined && priority !== null && priority !== "") {
      return { error: "An enhancement has no priority.", code: "support_priority_not_accepted" };
    }
    return { kind, priority: null };
  }
  if (priority === undefined || priority === null || priority === "") return { kind, priority: "normal" };
  if (typeof priority !== "string" || !PRIORITIES.includes(priority)) {
    return { error: `Priority must be one of: ${PRIORITIES.join(", ")}.`, code: "support_priority_invalid" };
  }
  return { kind, priority };
}

function isRequestId(v) { return typeof v === "string" && ID_RE.test(v); }

const _COLS = "id, kind, subject, priority, status, requester_id, created_at, updated_at";

function getRequest(db, id) {
  if (!isRequestId(id)) return null;
  return db.prepare(`SELECT ${_COLS} FROM support_requests WHERE id=?`).get(id) || null;
}

/** How many requests `userId` raised since `sinceIso`. */
function raisedSince(db, userId, sinceIso) {
  return db.prepare("SELECT COUNT(*) AS n FROM support_requests WHERE requester_id=? AND created_at>=?").get(userId, sinceIso).n;
}

/**
 * Insert a request and its first message. Call inside an IMMEDIATE transaction
 * (the number is read, then written). Returns the new request row.
 */
function insertRequest(db, { kind, subject, priority, text, requesterId }) {
  db.prepare("INSERT INTO support_counters (kind, last) VALUES (?, 0) ON CONFLICT(kind) DO NOTHING").run(kind);
  db.prepare("UPDATE support_counters SET last = last + 1 WHERE kind=?").run(kind);
  const n = db.prepare("SELECT last FROM support_counters WHERE kind=?").get(kind).last;
  const id = `${KINDS[kind].prefix}-${String(n).padStart(4, "0")}`;
  const at = now().toISOString();
  db.prepare("INSERT INTO support_requests (id, kind, subject, priority, status, requester_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(id, kind, subject, priority, "new", requesterId, at, at);
  db.prepare("INSERT INTO support_messages (request_id, author_id, from_team, body, created_at) VALUES (?,?,?,?,?)")
    .run(id, requesterId, 0, text, at);
  db.prepare("INSERT INTO support_status_history (request_id, actor_id, status, created_at) VALUES (?,?,?,?)")
    .run(id, requesterId, "new", at);
  return getRequest(db, id);
}

function messageCount(db, requestId) {
  return db.prepare("SELECT COUNT(*) AS n FROM support_messages WHERE request_id=?").get(requestId).n;
}

/**
 * The status a requester's reply leaves: waiting → in_progress; completed or
 * declined → new (reopened); anything else unchanged.
 */
function statusAfterRequesterReply(status) {
  if (status === "waiting") return "in_progress";
  if (status === "completed" || status === "declined") return "new";
  return status;
}

/**
 * Add a message (inside a transaction). `fromTeam` is how it is shown; the
 * status follows a requester's reply. Returns { status } (the status after) or
 * { error, code } when the request is full.
 */
function addMessage(db, request, { authorId, fromTeam, text }) {
  if (messageCount(db, request.id) >= MAX_MESSAGES) {
    return { error: `A request holds at most ${MAX_MESSAGES} messages. Raise a new request to carry on.`, code: "support_request_full" };
  }
  const at = now().toISOString();
  db.prepare("INSERT INTO support_messages (request_id, author_id, from_team, body, created_at) VALUES (?,?,?,?,?)")
    .run(request.id, authorId || null, fromTeam ? 1 : 0, text, at);
  const status = fromTeam ? request.status : statusAfterRequesterReply(request.status);
  db.prepare("UPDATE support_requests SET status=?, updated_at=? WHERE id=?").run(status, at, request.id);
  if (status !== request.status) {
    db.prepare("INSERT INTO support_status_history (request_id, actor_id, status, created_at) VALUES (?,?,?,?)")
      .run(request.id, authorId || null, status, at);
  }
  return { status };
}

/** Set the status (inside a transaction); a no-op when unchanged. Returns whether it changed. */
function setStatus(db, request, status, actorId) {
  if (status === request.status) return false;
  const at = now().toISOString();
  db.prepare("UPDATE support_requests SET status=?, updated_at=? WHERE id=?").run(status, at, request.id);
  db.prepare("INSERT INTO support_status_history (request_id, actor_id, status, created_at) VALUES (?,?,?,?)")
    .run(request.id, actorId || null, status, at);
  return true;
}

/** A person's display name, read live: first and last name, else the nickname, else null. */
function personName(db, userId) {
  if (!userId) return null;
  const u = db.prepare("SELECT first_name, last_name, nickname FROM users WHERE id=?").get(userId);
  if (!u) return null;
  const full = [u.first_name, u.last_name].filter(Boolean).join(" ").trim();
  return full || u.nickname || null;
}

/**
 * The support team: every active account (not blocked, not denied, approved)
 * whose role holds `support.manage`, read live. The built-in superadmin has no
 * address, so it is never mailed.
 */
function supportTeam(db) {
  const rbac = require("./rbac");
  const roles = rbac.roleIdsOfClass("all").filter(r => rbac.roleHasPermission(r, "support.manage", { live: true }));
  if (!roles.length) return [];
  return db.prepare(`SELECT id, email, first_name, last_name, nickname, timezone, role FROM users
    WHERE role IN (SELECT value FROM json_each(?)) AND blocked=0 AND denied_at IS NULL AND approved=1
    ORDER BY id`).all(JSON.stringify(roles));
}

// ── Where requests go: the app (portal) or an email address ──────────────────
// An installation whose support team works from a mailbox (an offline site, or
// one answered by another organisation) sets EMAIL mode: "Get help" then opens
// the person's own mail program with a template addressed there, and the app
// keeps no request. Stored as the setting `support_channel` ({mode, email}) by a
// global admin (Settings → Get help); with none stored, the environment's
// SUPPORT_MODE / SUPPORT_EMAIL; with neither, the portal. Email mode with no
// usable address is the portal (fail open to the in-app desk, never to nowhere).
const CHANNEL_SETTING = "support_channel";
const CHANNEL_EMAIL_MAX = 254;

function _channelFrom(mode, email) {
  const { isValidEmailFormat } = require("./util");
  const addr = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (mode === "email" && addr && addr.length <= CHANNEL_EMAIL_MAX && isValidEmailFormat(addr)) return { mode: "email", email: addr };
  return { mode: "portal", email: addr && addr.length <= CHANNEL_EMAIL_MAX && isValidEmailFormat(addr) ? addr : "" };
}

/** The channel in force: { mode: 'portal'|'email', email, source: 'settings'|'environment'|'default' }. */
function supportChannel(db) {
  let row = null;
  try { row = db.prepare("SELECT value FROM settings WHERE key=?").get(CHANNEL_SETTING); } catch (e) { require("./best-effort").swallowed("support:channel-read", e); }
  if (row && row.value) {
    try {
      const v = JSON.parse(row.value);
      if (v && typeof v === "object") return { ..._channelFrom(v.mode, v.email), source: "settings" };
    } catch (e) { require("./best-effort").swallowed("support:channel-parse", e); }
  }
  const envMode = String(process.env.SUPPORT_MODE || "").trim().toLowerCase();
  if (envMode || process.env.SUPPORT_EMAIL) return { ..._channelFrom(envMode, process.env.SUPPORT_EMAIL), source: "environment" };
  return { mode: "portal", email: "", source: "default" };
}

/** A channel as sent by Settings: { error, code, field } or { mode, email }. */
function validateChannel(body) {
  const b = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  if (b.mode !== "portal" && b.mode !== "email") return { error: "Choose where requests go: the app or an email address.", code: "support_channel_mode_invalid", field: "mode" };
  if (b.email !== undefined && b.email !== null && typeof b.email !== "string") return { error: "The address must be text.", code: "support_channel_email_invalid", field: "email" };
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  const { isValidEmailFormat } = require("./util");
  if (email && (email.length > CHANNEL_EMAIL_MAX || !isValidEmailFormat(email))) return { error: "That is not an email address.", code: "support_channel_email_invalid", field: "email" };
  if (b.mode === "email" && !email) return { error: "Email mode needs the address requests go to.", code: "support_channel_email_required", field: "email" };
  return { mode: b.mode, email };
}

module.exports = {
  CHANNEL_SETTING, supportChannel, validateChannel,
  KINDS, PRIORITIES, PRIORITY_LABELS, STATUSES, STATUS_LABELS,
  SUBJECT_MAX, MESSAGE_MAX, MAX_MESSAGES, MAX_PER_HOUR,
  validateSubject, validateMessage, validateKind, isRequestId,
  getRequest, raisedSince, insertRequest, messageCount, addMessage, setStatus,
  statusAfterRequesterReply, personName, supportTeam,
};
