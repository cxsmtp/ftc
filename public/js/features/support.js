"use strict";

// GET HELP — support cases and enhancement requests.
//
// Server: routes/support.js (data lib/support.js).
//
//   • "Get help" (account menu, command palette): anyone signed in to their own
//     account raises a SUPPORT CASE (numbered SUP-0001…, with a priority) or an
//     ENHANCEMENT (ENH-0001…), reads their own requests and adds to them. Never
//     while viewing as someone, and never the built-in superadmin, which has no
//     address to answer (getHelpOffered: the server refuses both too). In EMAIL
//     mode (Settings → Get help) it offers a ready-made email to the address the
//     platform names instead, and keeps nothing.
//   • The Support page (sidebar, `support.manage`): the queue of every request;
//     a row opens the request, where the team answers and moves its status.
//   • Settings → Get help: where requests go (the read: settings.view; the
//     change: settings.edit, drawn only where the read's can_edit says so).
//   • A link in a support email (`/?help=<id>`) opens that request once the app
//     is signed in: in the queue for the team, else in Get help.
//
// Every dialog is one `.ws-dialog-overlay` built by `_supDialog`; its body is
// re-rendered per view, and focus moves to the view's first control.

import { csrfHeaders, fetchJsonObject } from "../core/api.js";
import { setSafeHtml } from "../core/trusted-types.js";
import { esc, fmtDt } from "../ui/format.js";
import { overlayDismiss } from "../ui/modal.js";
import { showToast } from "../ui/toast.js";
import { renderLoadFailure, setListCount, colspanFor } from "../ui/list-controls.js";
import { registerHelpTips } from "../ui/help-tips.js";
import { adminCan, adminPaneLoaders, settingsCardOffered, workspaceHooks, getHelpOfferedNav } from "../ui/nav.js";

const PANE = 'admin-support-tab';
const OPEN_STATUSES = new Set(['new', 'in_progress', 'waiting']);
// Each status's badge tone (the event badges' measured pairs).
const STATUS_TONE = { new: 'late-entry', in_progress: 'upcoming', waiting: 'upcoming', completed: 'live', declined: 'ended' };

const TIPS = {
  'menu.get-help': 'Raise a support case or suggest an enhancement, and follow the answers. Only you and the support team see your requests.',
  'help.kind': 'A support case is something not working as it should; it has a priority. An enhancement is an idea for something the platform could do.',
  'help.requests': 'Only you and the support team can see your requests. You are emailed when the team answers or changes a request\'s status.',
  'support.page': 'Every support case and enhancement request raised on the platform. The person who raised one is emailed when you answer it or change its status, and you are emailed about each new request and each reply.',
  'support.status': 'Waiting for reply means you need something from the person who raised it; their reply moves it back to In progress. A reply to a completed or declined request reopens it as New.',
  'settings.support': 'Requests can be kept here, in the app, or sent to an email address your support team reads. In email mode, Get help opens the person\'s own email program with a template, and the app keeps nothing.',
};

function _plural(n, one, many) { return `${n} ${n === 1 ? one : (many || one + 's')}`; }

async function _send(method, path, body) {
  const r = await fetch(path, { method, headers: csrfHeaders({ 'Content-Type': 'application/json' }), body: body === undefined ? undefined : JSON.stringify(body) }).catch(() => null);
  const d = r ? await r.json().catch(() => ({})) : {};
  return { ok: !!(r && r.ok), status: r ? r.status : 0, d: d && typeof d === 'object' ? d : {} };
}

function _badge(status, label) {
  return `<span class="badge comp-badge comp-${esc(STATUS_TONE[status] || 'ended')}">${esc(label || status)}</span>`;
}

/** What an answer's `emailed` says, as one sentence for a toast (empty when all went). */
function _mailNote(emailed) {
  if (!emailed) return '';
  if (emailed.mail_off) return ' Email is off on this platform, so nobody was emailed.';
  if (emailed.deferred) return ' The email is still going out.';
  if (emailed.failed) return ` ${_plural(emailed.failed, 'email')} could not be sent.`;
  return '';
}

/** Get help is for a signed-in account acting as itself (the server refuses
 *  anything else): the account menu's own predicate (ui/nav.js). */
export const getHelpOffered = getHelpOfferedNav;

// ── one dialog shape ─────────────────────────────────────────────────────────

function _supDialog(id, title) {
  document.getElementById(id)?.remove();
  const ov = document.createElement('div');
  ov.id = id;
  ov.className = 'ws-dialog-overlay';
  setSafeHtml(ov, `<div class="card ws-dialog sup-dialog" role="dialog" aria-modal="true" aria-labelledby="${id}-title">
    <h3 id="${id}-title" class="modal-title">${esc(title)}</h3>
    <div class="sup-body"></div>
    <p class="ws-dialog-err" id="${id}-err" role="alert"></p>
    <div class="modal-foot"></div>
  </div>`);
  document.body.appendChild(ov);
  const close = () => ov.remove();
  overlayDismiss(ov, close);
  const err = (m) => { const e = ov.querySelector(`#${id}-err`); if (e) e.textContent = m || ''; };
  return { ov, close, err };
}

/**
 * Paint one view of a `_supDialog`: its title (text), body and footer (markup
 * every caller builds with esc()), then focus the view's first control.
 */
function _paint(dlg, title, body, foot, focusSel) {
  const ov = dlg.ov;
  if (title) ov.querySelector('.modal-title').textContent = title;
  dlg.err('');
  setSafeHtml(ov.querySelector('.sup-body'), body);
  setSafeHtml(ov.querySelector('.modal-foot'), foot);
  const f = (focusSel && ov.querySelector(focusSel)) || ov.querySelector('.sup-body input:not([disabled]),.sup-body select,.sup-body textarea,.sup-body button') || ov.querySelector('.modal-foot button');
  if (f) f.focus();
}

function _setBusy(btn, on) {
  if (!btn) return;
  btn.disabled = on;
  if (on) btn.setAttribute('aria-busy', 'true'); else btn.removeAttribute('aria-busy');
}

function _conversationHtml(req, { team = false } = {}) {
  const msgs = req.conversation || [];
  return `<ol class="sup-conv" aria-label="Conversation">${msgs.map(m => {
    const who = m.mine ? 'You' : (m.team && !team ? `${m.name} (support team)` : m.name);
    return `<li class="sup-msg${m.team ? ' is-team' : ''}${m.mine ? ' is-mine' : ''}">
      <p class="sup-msg-head"><strong>${esc(who)}</strong> <span class="t-muted">${esc(fmtDt(m.at, 'long'))}</span></p>
      <p class="sup-msg-text">${esc(m.text)}</p>
    </li>`;
  }).join('')}</ol>`;
}

function _factsHtml(req) {
  return `<p class="sup-facts">${_badge(req.status, req.status_label)} <span>${esc(req.id)}</span> · <span>${esc(req.kind_label)}</span>${req.priority_label ? ` · <span>${esc(req.priority_label)} priority</span>` : ''}</p>`;
}

// ── Get help (the requester) ─────────────────────────────────────────────────

let _mine = null;     // GET /api/support
let _helpSeq = 0;

/** Open Get help: the list, or one request (`id`). */
export async function openGetHelp({ id = null } = {}) {
  if (!getHelpOffered()) { showToast('Get help is for your own account. Return to it to raise or read a request.', 'error'); return; }
  const dlg = _supDialog('support-overlay', 'Get help');
  _paint(dlg, null, '<p class="ws-empty">Loading your requests…</p>', '<button type="button" class="btn secondary" data-sup-close>Close</button>');
  dlg.ov.addEventListener('click', (e) => {
    const t = e.target.closest('[data-sup]');
    if (e.target.closest('[data-sup-close]')) { dlg.close(); return; }
    if (!t) return;
    const what = t.dataset.sup;
    if (what === 'new') _helpNew(dlg);
    else if (what === 'list') _helpList(dlg);
    else if (what === 'open') _helpOpen(dlg, t.dataset.id);
    else if (what === 'retry') _helpList(dlg, { reload: true });
  });
  dlg.ov.addEventListener('change', (e) => {
    if (e.target.name === 'sup-kind') {
      const pr = dlg.ov.querySelector('#sup-priority-group');
      if (pr) pr.hidden = e.target.value !== 'case';
    }
  });
  await _helpList(dlg, { reload: true });
  if (id && _mine) _helpOpen(dlg, id);
}

async function _readMine() {
  const d = await fetchJsonObject('/api/support');
  return d && Array.isArray(d.requests) ? d : null;
}

async function _helpList(dlg, { reload = false } = {}) {
  const my = ++_helpSeq;
  if (reload || !_mine) {
    const d = await _readMine();
    if (my !== _helpSeq || !dlg.ov.isConnected) return;
    if (!d) {
      _paint(dlg, 'Get help', '<div class="load-failure" role="alert"><p>Your requests could not be loaded.</p><button type="button" class="btn secondary" data-sup="retry">Try again</button></div>',
        '<button type="button" class="btn secondary" data-sup-close>Close</button>');
      return;
    }
    _mine = d;
  }
  const email = _mine.channel && _mine.channel.mode === 'email' ? _mine.channel.email : '';
  const list = _mine.requests.length
    ? `<ul class="sup-list" aria-labelledby="sup-list-h">${_mine.requests.map(r => `<li><button type="button" class="sup-row" data-sup="open" data-id="${esc(r.id)}">
        <span class="sup-row-main"><strong>${esc(r.subject)}</strong><span class="t-muted">${esc(r.id)} · ${esc(r.kind_label)} · updated ${esc(fmtDt(r.updated_at, 'short'))}</span></span>${_badge(r.status, r.status_label)}</button></li>`).join('')}</ul>`
    : '<p class="ws-empty">You have not raised any requests yet.</p>';
  const lede = email
    ? `<p class="ws-dialog-lede">Requests here go by email to <strong>${esc(email)}</strong>. Start a new one and your email program opens with a template to fill in.</p>`
    : '<p class="ws-dialog-lede">Something not working, or an idea for the platform? Raise a request and the support team answers here and by email.</p>';
  _paint(dlg, 'Get help', `${lede}
    <div class="help-label-row"><h4 id="sup-list-h" class="sup-h">Your requests</h4><span data-help="help.requests" data-help-label="Your requests"></span></div>
    ${list}`,
  `<button type="button" class="btn secondary" data-sup-close>Close</button><button type="button" class="btn" data-sup="new">New request</button>`, '[data-sup="new"]');
}

function _mailtoHref(email) {
  const subject = 'Support request: ';
  const body = 'Is this a support case or an enhancement?\n\nWhat happened, or what would you like?\n\n\nWhat did you expect?\n\n\n'
    + `Platform: ${location.origin}\n`;
  return `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

function _helpNew(dlg) {
  const email = _mine && _mine.channel && _mine.channel.mode === 'email' ? _mine.channel.email : '';
  if (email) {
    _paint(dlg, 'New request', `<p>Requests go by email to <strong>${esc(email)}</strong>. The button below opens your email program with a template to fill in; the app keeps no copy.</p>`,
      `<button type="button" class="btn secondary" data-sup="list">Back</button><a class="btn" href="${esc(_mailtoHref(email))}">Write the email</a>`);
    return;
  }
  const lim = (_mine && _mine.limits) || { subject: 200, message: 10000 };
  const pri = ((_mine && _mine.priorities) || []).map(p => `<option value="${esc(p.id)}"${p.id === 'normal' ? ' selected' : ''}>${esc(p.label)}</option>`).join('');
  _paint(dlg, 'New request', `<form class="sup-form" id="sup-new-form" novalidate>
      <div class="help-label-row sup-kind-label"><span id="sup-kind-l">What is it?</span><span data-help="help.kind" data-help-label="Kind of request"></span></div>
      <fieldset class="sup-kind" aria-labelledby="sup-kind-l">
        <label class="checkbox-row"><input type="radio" name="sup-kind" value="case" checked/> <span>A support case: something is not working</span></label>
        <label class="checkbox-row"><input type="radio" name="sup-kind" value="enhancement"/> <span>An enhancement: an idea for the platform</span></label>
      </fieldset>
      <div class="form-group" id="sup-priority-group"><label for="sup-priority">Priority</label><select id="sup-priority">${pri}</select></div>
      <div class="form-group"><label for="sup-subject">Title</label><input id="sup-subject" type="text" maxlength="${esc(lim.subject)}" autocomplete="off"/></div>
      <div class="form-group"><label for="sup-text">Message</label><textarea id="sup-text" rows="6" maxlength="${esc(lim.message)}" placeholder="What happened, and what did you expect?"></textarea></div>
    </form>`,
  `<button type="button" class="btn secondary" data-sup="list">Back</button><button type="submit" form="sup-new-form" class="btn">Send request</button>`, '#sup-new-form input[name="sup-kind"]:checked');
  const form = dlg.ov.querySelector('#sup-new-form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = dlg.ov.querySelector('.modal-foot button[type="submit"]');
    if (btn && btn.disabled) return;
    const kind = form.querySelector('input[name="sup-kind"]:checked').value;
    const body = { kind, subject: form.querySelector('#sup-subject').value, text: form.querySelector('#sup-text').value };
    if (kind === 'case') body.priority = form.querySelector('#sup-priority').value;
    if (!body.subject.trim()) { dlg.err('Give your request a short title.'); form.querySelector('#sup-subject').focus(); return; }
    if (!body.text.trim()) { dlg.err('Write a message.'); form.querySelector('#sup-text').focus(); return; }
    _setBusy(btn, true);
    let r;
    try { r = await _send('POST', '/api/support', body); } finally { _setBusy(btn, false); }
    if (!dlg.ov.isConnected) return;
    if (r.d.code === 'support_by_email') { _mine = null; await _helpList(dlg, { reload: true }); _helpNew(dlg); return; }
    if (!r.ok || !r.d.request) { dlg.err(r.d.error || 'Your request was not sent. Try again.'); return; }
    showToast(`Request ${r.d.request.id} sent.${_mailNote(r.d.emailed)}`, 'success');
    _mine = null;
    _helpShow(dlg, r.d.request);
  });
}

async function _helpOpen(dlg, id) {
  const my = ++_helpSeq;
  const d = await fetchJsonObject(`/api/support/${encodeURIComponent(id)}`);
  if (my !== _helpSeq || !dlg.ov.isConnected) return;
  if (!d || !d.request) { dlg.err('That request could not be opened. It may not be yours.'); return; }
  _helpShow(dlg, d.request);
}

function _helpShow(dlg, req) {
  const lim = (_mine && _mine.limits) || { message: 10000 };
  const reply = req.can_reply
    ? `<form class="sup-form" id="sup-reply-form" novalidate><div class="form-group"><label for="sup-reply">Add a message</label><textarea id="sup-reply" rows="3" maxlength="${esc(lim.message)}"></textarea></div></form>`
    : '<p class="t-small">This request holds as many messages as it can. Raise a new request to carry on.</p>';
  _paint(dlg, req.subject, `${_factsHtml(req)}${_conversationHtml(req)}${reply}`,
    `<button type="button" class="btn secondary" data-sup="list">All requests</button>${req.can_reply ? '<button type="submit" form="sup-reply-form" class="btn">Send message</button>' : ''}`, '#sup-reply');
  const form = dlg.ov.querySelector('#sup-reply-form');
  if (!form) return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = dlg.ov.querySelector('.modal-foot button[type="submit"]');
    if (btn && btn.disabled) return;
    const text = form.querySelector('#sup-reply').value;
    if (!text.trim()) { dlg.err('Write a message.'); return; }
    _setBusy(btn, true);
    let r;
    try { r = await _send('POST', `/api/support/${encodeURIComponent(req.id)}/messages`, { text }); } finally { _setBusy(btn, false); }
    if (!dlg.ov.isConnected) return;
    if (!r.ok || !r.d.request) { dlg.err(r.d.error || 'Your message was not sent. Try again.'); return; }
    showToast(`Message sent.${_mailNote(r.d.emailed)}`, 'success');
    _mine = null;
    _helpShow(dlg, r.d.request);
  });
}

// ── the Support page (the team) ──────────────────────────────────────────────

let _queue = null;
let _queueSeq = 0;

export async function loadSupportQueue() {
  const body = document.getElementById('sup-queue-body');
  if (!body) return;
  if (!adminCan('support.manage')) return;
  const my = ++_queueSeq;
  if (!_queue) setSafeHtml(body, '<tr><td colspan="6" class="ws-empty">Loading the requests…</td></tr>');
  const d = await fetchJsonObject('/api/admin/support');
  if (my !== _queueSeq) return;
  if (!d || !Array.isArray(d.requests)) { _queue = null; renderLoadFailure('sup-queue-body', { noun: 'the support requests', retryAction: 'sup-queue-retry', colspan: colspanFor('sup-queue-body') }); return; }
  _queue = d;
  renderSupportQueue();
}

export function renderSupportQueue() {
  const body = document.getElementById('sup-queue-body');
  if (!body || !_queue) return;
  const show = document.getElementById('sup-filter')?.value || 'open';
  const rows = _queue.requests.filter(r => show === 'all' || OPEN_STATUSES.has(r.status));
  const total = _queue.requests.length;
  setListCount('sup-queue', { matched: rows.length, total, filtered: show !== 'all', queried: false });
  if (!rows.length) {
    setSafeHtml(body, `<tr><td colspan="6" class="ws-empty">${total ? 'No open requests. Choose All requests to see the finished ones.' : 'Nobody has raised a request yet.'}</td></tr>`);
    return;
  }
  setSafeHtml(body, rows.map(r => `<tr>
    <td class="cell-stack"><button type="button" class="link-btn sup-open" data-action="sup-team-open" data-id="${esc(r.id)}">${esc(r.subject)}</button><span class="sub">${esc(r.id)}</span></td>
    <td>${esc(r.requester_name || 'Deleted account')}</td>
    <td>${esc(r.kind_label)}</td>
    <td data-sort-value="${esc(r.priority ? ['urgent', 'high', 'normal', 'low'].indexOf(r.priority) : 9)}">${r.priority_label ? esc(r.priority_label) : '<span class="t-muted">—</span>'}</td>
    <td data-sort-value="${esc(r.status)}">${_badge(r.status, r.status_label)}</td>
    <td class="cell-stack" data-sort-value="${esc(r.updated_at)}">${esc(fmtDt(r.updated_at, 'short'))}<span class="sub">${esc(_plural(r.message_count, 'message'))}</span></td>
  </tr>`).join(''));
}

/** The team's view of one request: the conversation, an answer, the status. */
export async function openSupportRequest(id) {
  if (!adminCan('support.manage')) return;
  const dlg = _supDialog('support-team-overlay', 'Support request');
  _paint(dlg, null, '<p class="ws-empty">Loading the request…</p>', '<button type="button" class="btn secondary" data-sup-close>Close</button>');
  dlg.ov.addEventListener('click', (e) => { if (e.target.closest('[data-sup-close]')) dlg.close(); });
  const d = await fetchJsonObject(`/api/admin/support/${encodeURIComponent(id)}`);
  if (!dlg.ov.isConnected) return;
  if (!d || !d.request) { dlg.err('This request could not be loaded. It may have been deleted with its account.'); return; }
  _teamShow(dlg, d.request, d.statuses || []);
}

function _teamShow(dlg, req, statuses) {
  const r0 = req.requester;
  const who = r0 ? `<p class="sup-who">Raised by <strong>${esc(r0.name || r0.email || 'a deleted account')}</strong>${r0.email ? ` <span class="t-muted">${esc(r0.email)}</span>` : ''} on ${esc(fmtDt(req.created_at, 'long'))}</p>`
    : req.opened_by === 'watchdog' ? `<p class="sup-who">Opened by <strong>the server's watchdog</strong> on ${esc(fmtDt(req.created_at, 'long'))}. It notes here when the check passes again, and closes the case then if nobody has answered or moved it.</p>` : '';
  const opts = statuses.map(s => `<option value="${esc(s.id)}"${s.id === req.status ? ' selected' : ''}>${esc(s.label)}</option>`).join('');
  _paint(dlg, req.subject, `${_factsHtml(req)}${who}${_conversationHtml(req, { team: true })}
    <form class="sup-form" id="sup-team-form" novalidate>
      ${req.can_reply ? '<div class="form-group"><label for="sup-answer">Answer</label><textarea id="sup-answer" rows="3" maxlength="10000"></textarea></div>' : '<p class="t-small">This request holds as many messages as it can.</p>'}
      <div class="sup-status-row"><div class="form-group"><div class="help-label-row"><label for="sup-status">Status</label><span data-help="support.status" data-help-label="Status"></span></div><select id="sup-status">${opts}</select></div>
      <button type="button" class="btn secondary" data-sup-status>Set status</button></div>
    </form>`,
  `<button type="button" class="btn secondary" data-sup-close>Close</button>${req.can_reply ? '<button type="submit" form="sup-team-form" class="btn">Send answer</button>' : ''}`, '#sup-answer');
  const form = dlg.ov.querySelector('#sup-team-form');
  const after = (r, what) => {
    showToast(`${what}${_mailNote(r.d.emailed)}`, 'success');
    _queue = null;
    loadSupportQueue();
    _teamShow(dlg, r.d.request, statuses);
  };
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = dlg.ov.querySelector('.modal-foot button[type="submit"]');
    if (!btn || btn.disabled) return;
    const text = form.querySelector('#sup-answer').value;
    if (!text.trim()) { dlg.err('Write an answer.'); return; }
    _setBusy(btn, true);
    let r;
    try { r = await _send('POST', `/api/admin/support/${encodeURIComponent(req.id)}/messages`, { text }); } finally { _setBusy(btn, false); }
    if (!dlg.ov.isConnected) return;
    if (!r.ok || !r.d.request) { dlg.err(r.d.error || 'The answer was not sent. Try again.'); return; }
    after(r, 'Answer sent.');
  });
  form.querySelector('[data-sup-status]').addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    if (btn.disabled) return;
    const status = form.querySelector('#sup-status').value;
    _setBusy(btn, true);
    let r;
    try { r = await _send('POST', `/api/admin/support/${encodeURIComponent(req.id)}/status`, { status }); } finally { _setBusy(btn, false); }
    if (!dlg.ov.isConnected) return;
    if (!r.ok || !r.d.request) { dlg.err(r.d.error || 'The status was not changed. Try again.'); return; }
    after(r, r.d.changed ? `Status set to ${r.d.request.status_label}.` : 'The status was already that.');
  });
}

// ── Settings → Get help ──────────────────────────────────────────────────────

let _chSeq = 0;

export async function loadSupportChannelCard() {
  const card = document.getElementById('support-channel-card');
  if (!card) return;
  if (!settingsCardOffered('support-channel-card')) { card.style.display = 'none'; return; }
  card.style.display = '';
  const my = ++_chSeq;
  const d = await fetchJsonObject('/api/admin/support-channel');
  if (my !== _chSeq) return;
  if (!d || !d.mode) { renderLoadFailure('support-channel-body', { noun: 'where requests go', retryAction: 'sup-channel-retry' }); return; }
  _paintChannel(d);
}

function _paintChannel(d) {
  const host = document.getElementById('support-channel-body');
  if (!host) return;
  const can = !!d.can_edit && adminCan('settings.edit');
  const from = { settings: 'Chosen here.', environment: 'Set by the server\'s SUPPORT_MODE and SUPPORT_EMAIL. Saving here replaces them.', default: 'The default.' }[d.source] || '';
  const dis = can ? '' : ' disabled';
  setSafeHtml(host, `<fieldset class="sup-channel"${dis}><legend class="sr-only">Where requests go</legend>
      <label class="checkbox-row"><input type="radio" name="sup-channel-mode" value="portal"${d.mode === 'portal' ? ' checked' : ''}/> <span>In the app: people raise and follow requests under Get help</span></label>
      <label class="checkbox-row"><input type="radio" name="sup-channel-mode" value="email"${d.mode === 'email' ? ' checked' : ''}/> <span>By email: Get help opens a ready-made email to this address</span></label>
      <div class="form-group"><label for="sup-channel-email">Support email address</label><input id="sup-channel-email" type="email" maxlength="254" autocomplete="off" value="${esc(d.email || '')}"/></div>
    </fieldset>
    <p class="settings-hint">${esc(from)}${can ? '' : ' Only an administrator who can change settings can change this.'}</p>
    ${can ? '<button type="button" class="btn" data-action="sup-channel-save">Save</button>' : ''}`);
}

async function _saveChannel() {
  const host = document.getElementById('support-channel-body');
  if (!host) return;
  const mode = host.querySelector('input[name="sup-channel-mode"]:checked')?.value;
  const email = host.querySelector('#sup-channel-email')?.value || '';
  const btn = host.querySelector('[data-action="sup-channel-save"]');
  if (btn && btn.disabled) return;
  _setBusy(btn, true);
  let r;
  try { r = await _send('PUT', '/api/admin/support-channel', { mode, email }); } finally { _setBusy(btn, false); }
  if (!r.ok) { showToast(r.d.error || 'Nothing was saved.', 'error'); return; }
  showToast(r.d.mode === 'email' ? `Requests now go by email to ${r.d.email}.` : 'Requests are now kept in the app.', 'success');
  _paintChannel(r.d);
}

// ── a link from a support email: /?help=<id> ─────────────────────────────────

const _DL_KEY = 'ha:help-deeplink';
function _captureDeepLink() {
  try {
    const q = new URLSearchParams(location.search);
    const id = q.get('help');
    if (!id || !/^(SUP|ENH)-\d{4,}$/.test(id)) return;
    try { sessionStorage.setItem(_DL_KEY, id); } catch (_) { /* no storage: the link lands on the app */ }
    history.replaceState({}, '', '/');
  } catch (_) { /* malformed URL: ignore */ }
}
function _consumeDeepLink() {
  let id = null;
  try { id = sessionStorage.getItem(_DL_KEY); sessionStorage.removeItem(_DL_KEY); } catch (_) { id = null; }
  if (!id) return;
  // The team opens it in the queue's own dialog (any request); everyone else
  // opens their own in Get help (one that is not theirs says so there).
  if (adminCan('support.manage')) openSupportRequest(id);
  else if (getHelpOffered()) openGetHelp({ id });
}

/** Called once from boot(). */
export function initSupport({ registerAction, registerChange }) {
  registerHelpTips(TIPS);
  registerAction('open-get-help', () => openGetHelp());
  registerAction('sup-team-open', (e, el) => openSupportRequest(el.dataset.id));
  registerAction('sup-queue-retry', () => loadSupportQueue());
  registerAction('sup-queue-refresh', () => loadSupportQueue());
  registerAction('sup-channel-retry', () => loadSupportChannelCard());
  registerAction('sup-channel-save', () => _saveChannel());
  registerChange('sup-filter', () => renderSupportQueue());
  adminPaneLoaders.set(PANE, () => loadSupportQueue());
  document.addEventListener('admin:settings-loaded', () => loadSupportChannelCard());
  _captureDeepLink();
  for (const hook of ['adminNavBuilt', 'participantNavBuilt']) {
    const prev = workspaceHooks[hook];
    workspaceHooks[hook] = (...a) => { if (prev) prev(...a); _consumeDeepLink(); };
  }
}
