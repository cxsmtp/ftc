"use strict";

// AN EVENT'S INVITATIONS — the workspace Participants section's "Invitations"
// card (#ws-invitations). Owner decision, 10 Dec 2026: organisers see the
// invitations naming their event, and cancel or re-send one.
//
// Server: routes/invitations.js (GET /api/admin/competitions/:id/invitations,
// POST …/:key/cancel, POST …/:key/resend). Each row is named by the
// invitation's FINGERPRINT (`key`), never its id: the id is the invitation's
// registration link. Every offer (`can_resend`, `can_cancel`) and its refusal
// sentence is the routes' own answer, so the card never offers what they refuse.
//
// Inviting stays the header's Invite (one place per action): this card only
// lists what was sent. It shows inside a workspace only; on the cross-event
// People page it is hidden.

import { S } from "../core/state.js";
import { csrfHeaders, fetchJsonObject } from "../core/api.js";
import { setSafeHtml } from "../core/trusted-types.js";
import { esc, fmtDt } from "../ui/format.js";
import { showModal } from "../ui/modal.js";
import { showToast } from "../ui/toast.js";
import { renderLoadFailure } from "../ui/list-controls.js";
import { registerHelpTips } from "../ui/help-tips.js";
import { adminPaneLoaders, adminCan } from "../ui/nav.js";

const PANE = 'admin-participants-tab';
const STATUS_LABEL = {
  waiting: 'Waiting',
  undelivered: 'Not delivered',
  opted_out: 'Opted out of email',
  joined: 'Joined',
  cancelled: 'Cancelled',
};
const STATUS_TONE = { waiting: 'upcoming', undelivered: 'ended', opted_out: 'ended', joined: 'live', cancelled: 'ended' };

let _seq = 0;
let _data = null;      // the last answer, for the open event
let _compId = null;
const _busy = new Set(); // row keys with a write on its way

const TIPS = {
  'event.invitations': 'Everyone invited to this event by email, and where each invitation stands. Re-send mails the same invitation again (at most once every 10 minutes, never to an address that opted out of email). Cancel takes this event out of the invitation: one that names no other event can then no longer be used at all. Invitations do not expire.',
};

function _wsComp() { return S.adminSelectedCompetitionId || null; }

/** Called once from boot(). */
export function initEventInvitations({ registerAction }) {
  registerHelpTips(TIPS);
  // The Participants pane's own loader (ui/nav.js adminTab) runs first; this
  // adds the card, or hides it outside a workspace.
  const prev = adminPaneLoaders.get(PANE);
  adminPaneLoaders.set(PANE, () => { if (prev) prev(); loadEventInvitations(); });
  registerAction('ws-inv-refresh', () => loadEventInvitations());
  registerAction('ws-inv-retry', () => loadEventInvitations());
  registerAction('ws-inv-cancel', (e, el) => cancelInvitation(el.dataset.key));
  registerAction('ws-inv-resend', (e, el) => resendInvitation(el.dataset.key));
  document.addEventListener('admin:invitations-changed', () => { if (_shown()) loadEventInvitations(); });
}

function _shown() {
  const card = document.getElementById('ws-invitations');
  return !!(card && !card.hidden && _wsComp());
}

export async function loadEventInvitations() {
  const card = document.getElementById('ws-invitations');
  if (!card) return;
  const id = _wsComp();
  // Outside a workspace (the cross-event People page), or for a role that cannot
  // read an event's people, there is no card.
  if (!id || !adminCan('participants.view')) { card.hidden = true; _data = null; _compId = null; return; }
  card.hidden = false;
  const my = ++_seq;
  if (_compId !== id) { _data = null; _compId = id; }
  if (!_data) setSafeHtml(document.getElementById('ws-inv-body'), '<p class="ws-empty">Loading invitations…</p>');
  const d = await fetchJsonObject(`/api/admin/competitions/${encodeURIComponent(id)}/invitations`);
  if (my !== _seq || _wsComp() !== id) return;
  if (!d || !Array.isArray(d.invitations)) {
    _data = null;
    _paintSummary(null);
    renderLoadFailure('ws-inv-body', { noun: "this event's invitations", retryAction: 'ws-inv-retry' });
    return;
  }
  _data = d;
  _render();
}

function _paintSummary(d) {
  const el = document.getElementById('ws-inv-summary');
  if (!el) return;
  let next = '';
  if (d) {
    const n = d.invitations.length;
    const by = {};
    for (const r of d.invitations) by[r.status] = (by[r.status] || 0) + 1;
    const parts = Object.keys(STATUS_LABEL).filter(k => by[k]).map(k => `${by[k]} ${STATUS_LABEL[k].toLowerCase()}`);
    next = n ? `${n} ${n === 1 ? 'invitation' : 'invitations'}: ${parts.join(', ')}` : '0 invitations';
  }
  if (el.textContent !== next) el.textContent = next;
}

function _statusCell(r) {
  const label = STATUS_LABEL[r.status] || r.status;
  const when = r.status === 'joined' && r.joined_at ? `<span class="sub">${esc(fmtDt(r.joined_at, 'short'))}</span>`
    : r.status === 'cancelled' && r.cancelled_at ? `<span class="sub">${esc(fmtDt(r.cancelled_at, 'short'))}</span>` : '';
  return `<span class="badge comp-badge comp-${STATUS_TONE[r.status] || 'ended'}">${esc(label)}</span>${when}`;
}

// Sent again after its first mail (a minute's slack: the first send stamps its
// own clock a moment after the invitation is made).
function _resent(r) {
  if (!r.last_sent_at || !r.sent_at) return false;
  return Math.abs(Date.parse(r.last_sent_at) - Date.parse(r.sent_at)) > 60_000;
}

function _othersCell(r) {
  const names = (r.other_events || []).map(esc);
  if (r.other_events_withheld) names.push(`${esc(String(r.other_events_withheld))} other ${r.other_events_withheld === 1 ? 'event' : 'events'}`);
  return names.length ? names.join(', ') : '<span class="t-muted">—</span>';
}

function _actionsCell(r) {
  const busy = _busy.has(r.key);
  const btn = (action, label, can, why) => can
    ? `<button type="button" class="btn sm secondary" data-action="${action}" data-key="${esc(r.key)}" aria-label="${esc(label)} — invitation to ${esc(r.email)}"${busy ? ' disabled aria-busy="true"' : ''}>${esc(label)}</button>`
    : '';
  const out = btn('ws-inv-resend', 'Re-send', r.can_resend) + btn('ws-inv-cancel', 'Cancel', r.can_cancel);
  // A live invitation whose doors are withheld says why (a joined or cancelled
  // one needs no note: its status says it).
  const live = r.status === 'waiting' || r.status === 'undelivered' || r.status === 'opted_out';
  const notes = [];
  if (live && _data && !_data.can_manage) notes.push(_data.manage_refusal);
  else if (live) {
    if (!r.can_resend && r.resend_refusal) notes.push(r.resend_refusal);
    if (!r.can_cancel && r.cancel_refusal) notes.push(r.cancel_refusal);
  }
  return `<div class="ws-inv-actions">${out}${notes.map(n => `<span class="chip-note">${esc(n)}</span>`).join('')}</div>`;
}

function _render() {
  const body = document.getElementById('ws-inv-body');
  if (!body || !_data) return;
  _paintSummary(_data);
  const rows = _data.invitations;
  if (!rows.length) {
    setSafeHtml(body, `<p class="ws-empty">No invitations for this event yet.${adminCan('participants.enrol') ? ' Invite people with <strong>Invite</strong> at the top of the event.' : ''}</p>`);
    return;
  }
  const tr = rows.map(r => `<tr data-key="${esc(r.key)}">
    <td class="cell-addr">${esc(r.email)}</td>
    <td class="cell-stack" data-sort-value="${esc(r.status)}">${_statusCell(r)}</td>
    <td>${r.invited_by ? esc(r.invited_by) : '<span class="t-muted">—</span>'}</td>
    <td class="cell-stack" data-sort-value="${esc(r.last_sent_at || r.sent_at || '')}">${esc(fmtDt(r.sent_at, 'long'))}${_resent(r) ? `<span class="sub">Last sent ${esc(fmtDt(r.last_sent_at, 'long'))}</span>` : ''}</td>
    <td>${_othersCell(r)}</td>
    <td>${_actionsCell(r)}</td>
  </tr>`).join('');
  setSafeHtml(body, `<div class="table-card"><table class="dense" id="ws-inv-table" data-tcols="event-invitations" data-tcols-scope="${esc(_compId || '')}"><thead><tr>
    <th scope="col" data-tcol="invitee">Invitee</th>
    <th scope="col" data-tcol="status">Status</th>
    <th scope="col" data-tcol="invited_by">Invited by</th>
    <th scope="col" data-tcol="sent">Sent</th>
    <th scope="col" data-tcol="other_events">Other events</th>
    <th scope="col" data-tcol="actions" data-label=""><span class="sr-only">Actions</span></th>
  </tr></thead><tbody>${tr}</tbody></table></div>`);
}

function _row(key) { return (_data && _data.invitations || []).find(r => r.key === key) || null; }

async function _post(path) {
  const r = await fetch(path, { method: 'POST', headers: csrfHeaders({ 'Content-Type': 'application/json' }), body: '{}' }).catch(() => null);
  const d = r ? await r.json().catch(() => ({})) : {};
  return { ok: !!(r && r.ok), status: r ? r.status : 0, d };
}

export async function cancelInvitation(key) {
  const id = _wsComp(); const row = _row(key);
  if (!id || !row || _busy.has(key)) return;
  const others = Number((row.other_events || []).length + (row.other_events_withheld || 0)) || 0;
  const message = row.cancel_removes_whole
    ? `<strong>${esc(row.email)}</strong> can no longer use this invitation. If they sign up or sign in later, they are not added to this event by it.`
    : `This event is taken out of the invitation to <strong>${esc(row.email)}</strong>. It stays open for the ${others === 1 ? 'other event' : `${esc(String(others))} other events`} it names; any of its groups linked to this event come off it too.`;
  const ok = await showModal({ title: 'Cancel this invitation?', message, confirmText: 'Cancel invitation', cancelText: 'Keep it', confirmClass: 'danger' });
  if (!ok) return;
  _busy.add(key); _render();
  let r;
  try { r = await _post(`/api/admin/competitions/${encodeURIComponent(id)}/invitations/${encodeURIComponent(key)}/cancel`); }
  finally { _busy.delete(key); }
  if (!r.ok) showToast(r.d.error || 'Could not cancel the invitation. Nothing was changed.', 'error');
  else {
    const g = Number(r.d.groups_removed) || 0;
    const groups = g ? ` ${g === 1 ? 'A group' : `${g} groups`} linked to this event came off it too.` : '';
    showToast(r.d.already_cancelled ? 'That invitation was already cancelled.' : `Invitation to ${row.email} cancelled.${groups}`, 'success');
  }
  loadEventInvitations();
}

export async function resendInvitation(key) {
  const id = _wsComp(); const row = _row(key);
  if (!id || !row || _busy.has(key)) return;
  const ok = await showModal({ title: 'Re-send this invitation?', message: `The invitation email goes to <strong>${esc(row.email)}</strong> again, with the same link.`, confirmText: 'Re-send', confirmClass: '' });
  if (!ok) return;
  _busy.add(key); _render();
  let r;
  try { r = await _post(`/api/admin/competitions/${encodeURIComponent(id)}/invitations/${encodeURIComponent(key)}/resend`); }
  finally { _busy.delete(key); }
  if (!r.ok) showToast(r.d.error || 'Could not re-send the invitation.', 'error');
  else if (r.d.sent === true) showToast(`Invitation re-sent to ${row.email}.`, 'success');
  else if (r.d.deferred) showToast(`The invitation to ${row.email} is on its way; the mail server has not answered yet.`, 'success');
  else if (r.d.reason === 'unsubscribed') showToast(`${row.email} opted out of email, so nothing was sent.`, 'error');
  else if (r.d.link) {
    await showModal({ title: 'The email could not be sent', message: `The mail server did not take the invitation to <strong>${esc(row.email)}</strong>. You can share its link with them yourself:<p class="cell-addr" style="margin-top:8px">${esc(r.d.link)}</p>`, confirmText: 'Close', cancelText: '', confirmClass: '' });
  } else showToast(`The invitation to ${row.email} could not be sent. Try again later, or check the mail server.`, 'error');
  loadEventInvitations();
}
