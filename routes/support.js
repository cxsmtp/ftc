"use strict";

// GET HELP — support cases and enhancement requests (data: lib/support.js).
//
// The person who raised a request (any signed-in account, participant or admin):
//   GET  /api/support                 their own requests, the channel and the limits
//   POST /api/support                 { kind, subject, text, priority? } raise one
//   GET  /api/support/:id             one of their own (anything else: "No such request")
//   POST /api/support/:id/messages    { text } add to one of their own
//
// The SUPPORT TEAM (`support.manage`, platform-wide; built-in admin and superadmin):
//   GET  /api/admin/support                    every request (the queue)
//   GET  /api/admin/support/:id                any request
//   POST /api/admin/support/:id/messages       { text } answer
//   POST /api/admin/support/:id/status         { status } move it
//
// Where requests go (Settings → Get help):
//   GET  /api/admin/support-channel            settings.view
//   PUT  /api/admin/support-channel            settings.edit { mode, email }
//
// NOBODY RAISES OR READS A REQUEST WHILE VIEWING AS SOMEONE ELSE: a request is
// its owner's own words to the support team (403 `impersonation_support_refused`,
// every tier, reads included). The built-in superadmin has no account row, so it
// answers requests and raises none (403 `support_needs_account`).
//
// EMAIL (`support_request`, transactional): a new request reaches the requester
// (an acknowledgement) and the team; the requester's message reaches the team;
// the team's message and a status change reach the requester. Never the person
// who acted. The mail's SUBJECT names the request's number only, never its title
// (a subject is written to the recipient's History, which an organiser of their
// events can read); the title and message are in the body. Mail off or a failed
// send never fails the request: the answer's `emailed` says what went out.
//
// AUDIT: every change is an ORPHANED `support` event (scope id: the request's
// number) with the request context, naming the kind, priority and status, never
// the title or a message.

const db = require("../db");
const { requireParticipant, requireAdmin, requirePermission, rateLimit, destructiveAdminLimit, csrfProtection } = require("../lib/middleware");
const { recordOrphanedAuditEvent, recordSettingsEvent, runTxnWithMirrorBuffer, reqContext, getAdminIdentity } = require("../lib/audit");
const { isImpersonating } = require("../lib/impersonation");
const { _runBoundedWithDeadline } = require("../lib/util");
const { escapeHtml } = require("../lib/sanitise");
const { getPlatformName } = require("../lib/settings");
const { BASE_URL } = require("../lib/config");
const { now } = require("../lib/time");
const S = require("../lib/support");

const NO_SUCH = { error: "No such request, or it is not yours to see.", code: "support_request_not_found" };
const IMPERSONATION_REFUSED = {
  error: "Support requests are their owner's own. Return to your own account to raise or read one.",
  code: "impersonation_support_refused",
};
const MAIL_DEADLINE_MS = 10_000;

// ── the reader ───────────────────────────────────────────────────────────────

/**
 * The requester's door: any signed-in account (requireParticipant re-reads its
 * lifecycle), but the built-in superadmin, which has no account row, gets a 403
 * that names why, never the 401 a signed-out browser gets (a 401 would read as
 * a sign-out to the app).
 */
function requireRequester(req, res, next) {
  const s = req.session;
  if (s && !s.userId && s.builtinId === "superadmin") {
    return res.status(403).json({ error: "The built-in account has no address to answer. Sign in with your own account to raise a request.", code: "support_needs_account" });
  }
  return requireParticipant(req, res, next);
}

/** The signed-in account acting for itself, or a refusal already sent. */
function _requester(req, res) {
  if (isImpersonating(req)) { res.status(403).json(IMPERSONATION_REFUSED); return null; }
  const id = req.session.userId;
  const u = db.prepare("SELECT id, email, first_name, last_name, nickname FROM users WHERE id=?").get(id);
  if (!u) { res.status(401).json({ error: "Not authenticated" }); return null; }
  return u;
}

function _teamActorId(req) { return req.session.userId || null; }
function _showsEmail(req) { return require("../lib/rbac").actorPermissions(req).perms.has("participants.view"); }

function _summary(r, { viewerId = null } = {}) {
  return {
    id: r.id, kind: r.kind, kind_label: S.KINDS[r.kind].label, subject: r.subject,
    priority: r.priority, priority_label: r.priority ? S.PRIORITY_LABELS[r.priority] : null,
    status: r.status, status_label: S.STATUS_LABELS[r.status],
    created_at: r.created_at, updated_at: r.updated_at,
    mine: !!viewerId && r.requester_id === viewerId,
  };
}

function _full(r, { viewerId = null, team = false, showsEmail = false } = {}) {
  const out = _summary(r, { viewerId });
  const names = new Map();
  const nameOf = (id) => { if (!names.has(id)) names.set(id, S.personName(db, id)); return names.get(id); };
  out.conversation = db.prepare("SELECT id, author_id, from_team, body, created_at FROM support_messages WHERE request_id=? ORDER BY id").all(r.id)
    .map(m => ({
      id: m.id, at: m.created_at, team: !!m.from_team, text: m.body,
      mine: !!viewerId && m.author_id === viewerId,
      // A team message names its author to the team, and to the requester as
      // the support team (with the name, when the author still exists). A
      // deleted author reads as "a former team member".
      name: m.from_team
        ? (m.author_id ? (nameOf(m.author_id) || "A former team member") : "Support team")
        : (nameOf(m.author_id) || "The requester"),
    }));
  out.history = db.prepare("SELECT actor_id, status, created_at FROM support_status_history WHERE request_id=? ORDER BY id").all(r.id)
    .map(h => ({ at: h.created_at, status: h.status, status_label: S.STATUS_LABELS[h.status] || h.status }));
  out.message_count = out.conversation.length;
  out.can_reply = out.message_count < S.MAX_MESSAGES;
  if (team) {
    const u = db.prepare("SELECT id, email, first_name, last_name, nickname FROM users WHERE id=?").get(r.requester_id);
    // The address only to a reader who may see people (`participants.view`), the
    // rule the staff-teams directory's `has_account` follows; the name to any
    // holder of support.manage, who answers in the app.
    out.requester = u ? { id: u.id, name: S.personName(db, u.id), ...(showsEmail ? { email: u.email } : {}) } : null;
  }
  return out;
}

// ── email ────────────────────────────────────────────────────────────────────

function _textHtml(text) {
  return escapeHtml(text).replace(/\n/g, "<br/>");
}

/**
 * One mail to one recipient. `event`: created | message | status; `to`:
 * requester | team.
 */
function _compose(request, { event, to, message, actorName }) {
  const { buildEmail } = require("../lib/email");
  const platform = getPlatformName();
  const label = S.KINDS[request.kind].label;
  const what = {
    created: to === "team" ? "new request" : "we received your request",
    message: to === "team" ? "new message" : "new reply",
    status: `now ${S.STATUS_LABELS[request.status].toLowerCase()}`,
  }[event];
  const subject = `${platform} — ${label} ${request.id}: ${what}`;
  const facts = `<p><strong>${escapeHtml(request.id)}</strong> · ${escapeHtml(label)}${request.priority ? ` · ${escapeHtml(S.PRIORITY_LABELS[request.priority])} priority` : ""} · ${escapeHtml(S.STATUS_LABELS[request.status])}</p>
    <p><strong>${escapeHtml(request.subject)}</strong></p>`;
  let lead;
  if (event === "created" && to === "requester") lead = `<p>Thank you. We received your ${escapeHtml(label.toLowerCase())} and will answer here and by email.</p>`;
  else if (event === "created") lead = `<p>${escapeHtml(actorName || "Someone")} raised a new ${escapeHtml(label.toLowerCase())}.</p>`;
  else if (event === "message" && to === "team") lead = `<p>${escapeHtml(actorName || "The requester")} added a message.</p>`;
  else if (event === "message") lead = `<p>The support team answered your request.</p>`;
  else lead = `<p>Your request is now <strong>${escapeHtml(S.STATUS_LABELS[request.status])}</strong>.</p>`;
  const quote = message ? `<blockquote style="margin:12px 0;padding:8px 12px;border-left:3px solid #ccc">${_textHtml(message)}</blockquote>` : "";
  const { html, text } = buildEmail(platform, {
    greeting: null,
    body: lead + facts + quote,
    linkUrl: `${BASE_URL}/?help=${encodeURIComponent(request.id)}`,
    linkText: to === "team" ? "Open the request" : "Open your request",
    fallbackNote: to === "team"
      ? "You receive this because your role answers support requests."
      : "Reply in the app, not to this email: replies to this address are not read.",
  });
  return { subject, html, text };
}

/**
 * Mail everyone this change concerns, never the actor. Waits at most 10 s, then
 * reports: { sent, failed, deferred, mail_off }.
 */
async function _mail(request, event, { fromTeam = false, actorId = null, message = null, actorName = null } = {}) {
  const { sendEmailLogged, mailConfigured } = require("../lib/email");
  const jobs = [];
  if (event === "created" || ((event === "message" || event === "status") && fromTeam)) {
    const u = db.prepare("SELECT id, email FROM users WHERE id=?").get(request.requester_id);
    if (u && u.email && (event === "created" || u.id !== actorId)) jobs.push(["requester", u]);
  }
  if (!fromTeam && event !== "status") {
    for (const m of S.supportTeam(db)) if (m.id !== actorId && m.email) jobs.push(["team", m]);
  }
  const out = { sent: 0, failed: 0, deferred: false, mail_off: !mailConfigured() };
  if (!jobs.length) return out;
  const tasks = jobs.map(([to, u]) => async () => {
    const mail = _compose(request, { event, to, message, actorName });
    let ok = false;
    try { ok = await sendEmailLogged(u.id, { to: u.email, ...mail }, "support_request", { competitionId: null }); } catch (_) { ok = false; }
    if (ok) out.sent++; else out.failed++;
  });
  const r = await _runBoundedWithDeadline(tasks, 4, MAIL_DEADLINE_MS);
  out.deferred = !!r.deferred;
  return out;
}


// ── routes ───────────────────────────────────────────────────────────────────

module.exports = function register(app) {
  const readLimit = rateLimit(60_000, 120, "support-read");
  const writeLimit = rateLimit(60_000, 30, "support-write");

  app.get("/api/support", requireRequester, readLimit, (req, res) => {
    const u = _requester(req, res); if (!u) return;
    const rows = db.prepare("SELECT id, kind, subject, priority, status, requester_id, created_at, updated_at FROM support_requests WHERE requester_id=? ORDER BY updated_at DESC, id DESC").all(u.id);
    const channel = S.supportChannel(db);
    res.json({
      requests: rows.map(r => _summary(r, { viewerId: u.id })),
      channel: { mode: channel.mode, email: channel.mode === "email" ? channel.email : "" },
      kinds: Object.entries(S.KINDS).map(([id, k]) => ({ id, label: k.label })),
      priorities: S.PRIORITIES.map(id => ({ id, label: S.PRIORITY_LABELS[id] })),
      limits: { subject: S.SUBJECT_MAX, message: S.MESSAGE_MAX, messages: S.MAX_MESSAGES, per_hour: S.MAX_PER_HOUR },
    });
  });

  app.post("/api/support", requireRequester, writeLimit, csrfProtection, async (req, res) => {
    const u = _requester(req, res); if (!u) return;
    const channel = S.supportChannel(db);
    if (channel.mode === "email") {
      return res.status(409).json({ error: `Requests go by email here: write to ${channel.email}.`, code: "support_by_email", email: channel.email });
    }
    const k = S.validateKind(req.body?.kind, req.body?.priority);
    if (k.error) return res.status(400).json({ error: k.error, code: k.code, field: k.code.startsWith("support_priority") ? "priority" : "kind" });
    const s = S.validateSubject(req.body?.subject);
    if (s.error) return res.status(400).json({ error: s.error, code: s.code, field: "subject" });
    const m = S.validateMessage(req.body?.text);
    if (m.error) return res.status(400).json({ error: m.error, code: m.code, field: "text" });
    let request = null, refused = null;
    const txn = db.transaction(() => {
      const since = new Date(now().getTime() - 3_600_000).toISOString();
      if (S.raisedSince(db, u.id, since) >= S.MAX_PER_HOUR) {
        refused = { error: `You raised ${S.MAX_PER_HOUR} requests in the last hour. Add to one of them instead, or try again later.`, code: "support_too_many" };
        return;
      }
      request = S.insertRequest(db, { kind: k.kind, subject: s.subject, priority: k.priority, text: m.text, requesterId: u.id });
      recordOrphanedAuditEvent("support", request.id, "support_request_created", u.email, { kind: request.kind, ...(request.priority ? { priority: request.priority } : {}), ...reqContext(req) });
    });
    // IMMEDIATE: the hourly count and the number are read before the insert.
    runTxnWithMirrorBuffer(() => txn.immediate());
    if (refused) return res.status(429).json(refused);
    const emailed = await _mail(request, "created", { actorId: u.id, message: m.text, actorName: S.personName(db, u.id) });
    res.status(201).json({ ok: true, request: _full(S.getRequest(db, request.id) || request, { viewerId: u.id }), emailed });
  });

  app.get("/api/support/:id", requireRequester, readLimit, (req, res) => {
    const u = _requester(req, res); if (!u) return;
    const r = S.getRequest(db, req.params.id);
    if (!r || r.requester_id !== u.id) return res.status(404).json(NO_SUCH);
    res.json({ request: _full(r, { viewerId: u.id }) });
  });

  app.post("/api/support/:id/messages", requireRequester, writeLimit, csrfProtection, async (req, res) => {
    const u = _requester(req, res); if (!u) return;
    const r0 = S.getRequest(db, req.params.id);
    if (!r0 || r0.requester_id !== u.id) return res.status(404).json(NO_SUCH);
    const m = S.validateMessage(req.body?.text);
    if (m.error) return res.status(400).json({ error: m.error, code: m.code, field: "text" });
    let out = null;
    const txn = db.transaction(() => {
      const r = S.getRequest(db, r0.id);
      if (!r) { out = { gone: true }; return; }
      out = S.addMessage(db, r, { authorId: u.id, fromTeam: false, text: m.text });
      if (!out.error) recordOrphanedAuditEvent("support", r.id, "support_message_added", u.email, { kind: r.kind, from_team: false, ...(out.status !== r.status ? { status: { from: r.status, to: out.status } } : {}), ...reqContext(req) });
    });
    runTxnWithMirrorBuffer(() => txn.immediate());
    if (out.gone) return res.status(404).json(NO_SUCH);
    if (out.error) return res.status(409).json({ error: out.error, code: out.code });
    const now1 = S.getRequest(db, r0.id);
    const emailed = await _mail(now1, "message", { fromTeam: false, actorId: u.id, message: m.text, actorName: S.personName(db, u.id) });
    res.json({ ok: true, request: _full(S.getRequest(db, r0.id) || now1, { viewerId: u.id }), emailed });
  });

  // ── the support team ──────────────────────────────────────────────────────

  app.get("/api/admin/support", requireAdmin, requirePermission("support.manage"), (req, res) => {
    const me = _teamActorId(req);
    const rows = db.prepare(`SELECT r.id, r.kind, r.subject, r.priority, r.status, r.requester_id, r.created_at, r.updated_at,
        (SELECT COUNT(*) FROM support_messages m WHERE m.request_id=r.id) AS message_count
      FROM support_requests r ORDER BY r.updated_at DESC, r.id DESC`).all();
    const names = new Map();
    const nameOf = (id) => { if (!names.has(id)) names.set(id, S.personName(db, id)); return names.get(id); };
    res.json({
      requests: rows.map(r => ({ ..._summary(r, { viewerId: me }), message_count: r.message_count, requester_name: nameOf(r.requester_id) })),
      statuses: S.STATUSES.map(id => ({ id, label: S.STATUS_LABELS[id] })),
      kinds: Object.entries(S.KINDS).map(([id, k]) => ({ id, label: k.label })),
      priorities: S.PRIORITIES.map(id => ({ id, label: S.PRIORITY_LABELS[id] })),
    });
  });

  app.get("/api/admin/support/:id", requireAdmin, requirePermission("support.manage"), (req, res) => {
    const r = S.getRequest(db, req.params.id);
    if (!r) return res.status(404).json(NO_SUCH);
    res.json({ request: _full(r, { viewerId: _teamActorId(req), team: true, showsEmail: _showsEmail(req) }), statuses: S.STATUSES.map(id => ({ id, label: S.STATUS_LABELS[id] })) });
  });

  app.post("/api/admin/support/:id/messages", requireAdmin, requirePermission("support.manage"), destructiveAdminLimit, csrfProtection, async (req, res) => {
    const r0 = S.getRequest(db, req.params.id);
    if (!r0) return res.status(404).json(NO_SUCH);
    const m = S.validateMessage(req.body?.text);
    if (m.error) return res.status(400).json({ error: m.error, code: m.code, field: "text" });
    const me = _teamActorId(req);
    // Someone on the team answering their OWN request writes as its requester:
    // their reply moves its status as any requester's does, and the team hears of it.
    const fromTeam = r0.requester_id !== me;
    let out = null;
    const txn = db.transaction(() => {
      const r = S.getRequest(db, r0.id);
      if (!r) { out = { gone: true }; return; }
      out = S.addMessage(db, r, { authorId: me, fromTeam, text: m.text });
      if (!out.error) recordOrphanedAuditEvent("support", r.id, "support_message_added", getAdminIdentity(req), { kind: r.kind, from_team: fromTeam, ...(out.status !== r.status ? { status: { from: r.status, to: out.status } } : {}), ...reqContext(req) });
    });
    runTxnWithMirrorBuffer(() => txn.immediate());
    if (out.gone) return res.status(404).json(NO_SUCH);
    if (out.error) return res.status(409).json({ error: out.error, code: out.code });
    const now1 = S.getRequest(db, r0.id);
    const emailed = await _mail(now1, "message", { fromTeam, actorId: me, message: m.text, actorName: S.personName(db, me) });
    res.json({ ok: true, request: _full(S.getRequest(db, r0.id) || now1, { viewerId: me, team: true, showsEmail: _showsEmail(req) }), emailed });
  });

  app.post("/api/admin/support/:id/status", requireAdmin, requirePermission("support.manage"), destructiveAdminLimit, csrfProtection, async (req, res) => {
    const r0 = S.getRequest(db, req.params.id);
    if (!r0) return res.status(404).json(NO_SUCH);
    const status = req.body?.status;
    if (typeof status !== "string" || !S.STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${S.STATUSES.join(", ")}.`, code: "support_status_invalid", field: "status" });
    }
    const me = _teamActorId(req);
    let changed = false;
    const txn = db.transaction(() => {
      const r = S.getRequest(db, r0.id);
      if (!r) return;
      changed = S.setStatus(db, r, status, me);
      if (changed) recordOrphanedAuditEvent("support", r.id, "support_status_changed", getAdminIdentity(req), { kind: r.kind, status: { from: r.status, to: status }, ...reqContext(req) });
    });
    runTxnWithMirrorBuffer(() => txn.immediate());
    const now1 = S.getRequest(db, r0.id);
    if (!now1) return res.status(404).json(NO_SUCH);
    const emailed = changed ? await _mail(now1, "status", { fromTeam: true, actorId: me }) : { sent: 0, failed: 0, deferred: false, mail_off: false };
    res.json({ ok: true, changed, request: _full(now1, { viewerId: me, team: true, showsEmail: _showsEmail(req) }), emailed });
  });

  // ── where requests go ─────────────────────────────────────────────────────

  app.get("/api/admin/support-channel", requireAdmin, requirePermission("settings.view"), (req, res) => {
    const c = S.supportChannel(db);
    const perms = require("../lib/rbac").actorPermissions(req).perms;
    res.json({ mode: c.mode, email: c.email, source: c.source, can_edit: perms.has("settings.edit") });
  });

  app.put("/api/admin/support-channel", requireAdmin, requirePermission("settings.edit"), destructiveAdminLimit, csrfProtection, (req, res) => {
    const v = S.validateChannel(req.body);
    if (v.error) return res.status(400).json({ error: v.error, code: v.code, field: v.field });
    const before = S.supportChannel(db);
    const txn = db.transaction(() => {
      db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
        .run(S.CHANNEL_SETTING, JSON.stringify({ mode: v.mode, email: v.email }));
      recordSettingsEvent(S.CHANNEL_SETTING, "updated", getAdminIdentity(req), {
        mode: { from: before.mode, to: v.mode },
        ...(before.email !== v.email ? { email: { from: before.email || null, to: v.email || null } } : {}),
        ...reqContext(req),
      });
    });
    runTxnWithMirrorBuffer(() => txn());
    const c = S.supportChannel(db);
    res.json({ ok: true, mode: c.mode, email: c.email, source: c.source, can_edit: true });
  });
};
