"use strict";

// The mail a support request's change sends (routes/support.js and the
// watchdog's own cases, lib/support-watchdog.js): one composer, one sender.
// The rules are routes/support.js's header (EMAIL): never the person who acted,
// the subject names the number only, a failed send never fails the change.

const db = require("../db");
const { _runBoundedWithDeadline } = require("./util");
const { escapeHtml } = require("./sanitise");
const { getPlatformName } = require("./settings");
const { BASE_URL } = require("./config");
const S = require("./support");

const MAIL_DEADLINE_MS = 10_000;

// ── email ────────────────────────────────────────────────────────────────────

function _textHtml(text) {
  return escapeHtml(text).replace(/\n/g, "<br/>");
}

/**
 * One mail to one recipient. `event`: created | message | status; `to`:
 * requester | team.
 */
function _compose(request, { event, to, message, actorName }) {
  const { buildEmail } = require("./email");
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
async function mailSupportChange(request, event, { fromTeam = false, actorId = null, message = null, actorName = null } = {}) {
  const { sendEmailLogged, mailConfigured } = require("./email");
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


module.exports = { mailSupportChange, MAIL_DEADLINE_MS };
