"use strict";

// SETTINGS → BACKUPS (v9.10.0; routes/backups.js, lib/backups.js).
//
// One card: how backups are made (encrypted with this server's key, with
// BACKUP_PASSPHRASE, or plain), the schedule, the newest backup and the last
// attempt; this server's backup key (shown, copied and downloaded only by a
// superadmin, who then confirms "I have saved it"); Back up now; the list, each
// with Download and Restore; and a restore from a file (with the key of the
// server that made it). A restore is checked end to end, then waits for the next
// start; the card says so, with Restart now (Update & recovery's own restart)
// and Cancel. Every fact and refusal comes from the routes; nothing here decides
// what a backup holds or whether a key opens it.

import { S } from "../core/state.js";
import { csrfHeaders, fetchJsonObject } from "../core/api.js";
import { setSafeHtml } from "../core/trusted-types.js";
import { esc, fmtDt } from "../ui/format.js";
import { renderLoadFailure } from "../ui/list-controls.js";
import { showModal } from "../ui/modal.js";
import { showToast } from "../ui/toast.js";
import { downloadBlob } from "../ui/download.js";
import { copyText } from "../ui/clipboard.js";
import { adminCan } from "../ui/nav.js";
import { registerHelpTips } from "../ui/help-tips.js";
import { refreshAdminBanners } from "./admin-alerts.js";
import { recoveryRestart, selectSettingsSection } from "./settings-admin.js";

let _seq=0;
let _busy=false;          // a request from this card is on its way
let _shownKey=null;       // {key, fingerprint} while the key is on screen
let _restoreFrom=null;    // a listed backup chosen for Restore, or null (a file)

const _MODE_WORDS={
  server_key:'Encrypted with this server’s backup key.',
  passphrase:'Encrypted with the passphrase set where the server runs (BACKUP_PASSPHRASE).',
  off:'Not encrypted: BACKUP_ENCRYPTION=off is set where the server runs. Anyone who gets a copy can read everything in it.',
};
const _PROBLEM_WORDS={
  passphrase_short:'No backup is made: BACKUP_PASSPHRASE is shorter than 16 characters. Make it longer and restart the server.',
  key_unreadable:'No backup is made: this server’s backup key file (.backup-key in the data folder) cannot be read.',
};
const _MAIL_WORDS={mark_sent:'Treat it as already sent',resend:'Send it again'};

function _size(b){
  if(typeof b!=='number')return 'unknown size';
  if(b<1024*1024)return `${Math.max(1,Math.round(b/1024))} KB`;
  if(b<1024*1024*1024)return `${(b/(1024*1024)).toFixed(1)} MB`;
  return `${(b/(1024*1024*1024)).toFixed(2)} GB`;
}
function _facts(rows){ return `<dl class="settings-facts-list">${rows.map(([k,v,html])=>`<div><dt>${esc(k)}</dt><dd>${html!=null?html:esc(v)}</dd></div>`).join('')}</dl>`; }

export async function loadBackupsCard(){
  const body=document.getElementById('backups-body');
  if(!body)return;
  const seq=++_seq;
  const d=await fetchJsonObject('/api/admin/backups');
  if(seq!==_seq)return;
  if(!d){ renderLoadFailure('backups-body',{noun:'the backups',retryAction:'backups-retry'}); return; }
  S._backups=d;
  _render(d);
}

function _render(d){
  const body=document.getElementById('backups-body');
  if(!body)return;
  const may=adminCan('ops.backup');
  const sched=d.schedule||{};
  const last=d.last;
  const rows=[
    ['Encryption',d.encryption==='broken'?(_PROBLEM_WORDS[d.encryption_problem]||'No backup is made: the encryption setting is not usable.'):(_MODE_WORDS[d.encryption]||'Unknown')],
    ['Schedule',sched.interval_hours>0?`Every ${sched.interval_hours} hour${sched.interval_hours===1?'':'s'}, the first a minute after the server starts. The newest ${sched.keep} are kept.`:`Off (BACKUP_INTERVAL_HOURS=0): only the backups made here. The newest ${sched.keep} are kept.`],
    ['Newest backup',d.newest_at?fmtDt(d.newest_at,'long'):'None yet'],
  ];
  if(last&&last.ok===false)rows.push(['Last attempt','',`<span class="badge red">Failed</span> ${esc(fmtDt(last.at,'long'))}${last.code?` <span class="wd-line wd-note">${esc(last.code)}</span>`:''}`]);
  if(d.folder&&d.folder.same_disk_as_data===true)rows.push(['Where they are kept','On the same disk as the data. A disk failure loses both: download a backup now and then, or keep copies with the server’s own backups.']);
  let html=_facts(rows);

  // The key: a superadmin's, while backups use this server's key.
  if(d.encryption==='server_key'){
    html+='<h4 class="settings-facts-title">This server’s backup key</h4>';
    if(!may){
      html+=`<p class="settings-help">${d.key_saved?'A superadmin has saved the key.':'A superadmin has not saved the key yet.'} Only a superadmin can see it.</p>`;
    }else if(_shownKey){
      html+='<p class="settings-help">Keep it somewhere other than this server, such as a password manager. Without it, a backup cannot be restored on a new server. It is never emailed, and never put in a backup.</p>'
        +`<p class="backup-key" id="backup-key-text">${esc(_shownKey.key)}</p>`
        +'<div class="backup-actions"><button type="button" class="btn secondary" data-action="backups-key-copy">Copy</button><button type="button" class="btn secondary" data-action="backups-key-download">Download</button>'
        +(d.key_saved?'<button type="button" class="btn secondary" data-action="backups-key-hide">Hide</button>':'<button type="button" class="btn" data-action="backups-key-saved">I have saved it</button>')+'</div>';
    }else if(d.key_saved){
      html+=`<p class="settings-help">Saved ${esc(fmtDt(d.key_saved_at,'long'))}.</p><div class="backup-actions"><button type="button" class="btn secondary" data-action="backups-key-show">Show the key</button></div>`;
    }else{
      html+='<div class="settings-warning" role="note"><strong>Save this key now.</strong> Backups are encrypted with it. Showing it is recorded.</div><div class="backup-actions"><button type="button" class="btn" data-action="backups-key-show">Show the key</button></div>';
    }
  }

  // Back up now, and the list.
  html+='<h4 class="settings-facts-title">Backups</h4>';
  if(may)html+=`<div class="backup-actions"><button type="button" class="btn secondary" data-action="backups-run"${d.running||d.encryption==='broken'?' disabled':''}>${d.running?'Backing up…':'Back up now'}</button></div>`;
  const list=Array.isArray(d.backups)?d.backups:[];
  if(!list.length)html+='<p class="settings-help">No backups yet.</p>';
  else{
    html+='<div class="table-card backups-table-card"><table class="dense" data-tcols="backups"><thead><tr><th scope="col" data-col="made">Made</th><th scope="col" data-col="size">Size</th><th scope="col" data-col="encrypted">Encryption</th><th scope="col" data-col="version">Version</th>'+(may?'<th scope="col" data-col="actions">Actions</th>':'')+'</tr></thead><tbody>'
      +list.map(b=>`<tr><td data-sort-value="${esc(b.created_at||'')}">${esc(b.created_at?fmtDt(b.created_at,'full'):'Unknown')}</td><td data-sort-value="${Number(b.bytes)||0}">${esc(_size(b.bytes))}</td><td>${esc(b.readable===false?'Cannot be read':b.encrypted?(b.key_kind==='passphrase'?'Passphrase':'Server key'):'None')}</td><td>${esc(b.app_version||'—')}</td>`
        +(may?`<td><div class="backup-row-actions"><button type="button" class="btn sm secondary" data-action="backups-download" data-name="${esc(b.name)}" aria-label="Download — the backup made ${esc(b.created_at?fmtDt(b.created_at,'long'):'')}">Download</button><button type="button" class="btn sm secondary" data-action="backups-restore-pick" data-name="${esc(b.name)}" aria-label="Restore… — the backup made ${esc(b.created_at?fmtDt(b.created_at,'long'):'')}">Restore…</button></div></td>`:'')+'</tr>').join('')
      +'</tbody></table></div>';
  }

  // Restore.
  html+='<h4 class="settings-facts-title" id="backups-restore-heading">Restore</h4>';
  const st=d.staged_restore;
  if(st){
    html+=`<div class="settings-warning" role="note"><strong>A restore is waiting for the next start.</strong> The backup made ${esc(fmtDt(st.backup_created_at,'long'))} replaces all of this server’s data the next time it starts. Email about what ended after that backup: ${esc((_MAIL_WORDS[st.mail_choice]||'').toLowerCase())}. Chosen by ${esc(st.staged_by||'unknown')}, ${esc(fmtDt(st.staged_at,'long'))}.</div>`;
    if(may)html+='<div class="backup-actions">'+(d.restart&&d.restart.supported&&adminCan('ops.recovery')?'<button type="button" class="btn" data-action="backups-restart">Restart now to restore</button>':'')+'<button type="button" class="btn secondary" data-action="backups-restore-cancel">Cancel the restore</button></div>'
      +(d.restart&&d.restart.supported?'':'<p class="settings-help">This server cannot be restarted from here: restart it where it runs.</p>');
  }else if(!may){
    html+='<p class="settings-help">Only a superadmin can restore a backup.</p>';
  }else{
    html+='<p class="settings-help">Replaces all of this server’s data with a backup at the next start. The data it replaces stays on the server, in a folder whose name starts “replaced” and gives the time. Everyone is signed out.</p>'
      +'<div id="backups-restore-form" class="backup-restore-form">'
      +(_restoreFrom
        ?`<p class="settings-help" id="backups-restore-source">Restoring the backup made ${esc(_restoreFromLabel(list))}. <button type="button" class="link-btn-inline" data-action="backups-restore-file">Choose a file instead</button></p>`
        :`<div class="form-group"><label for="backups-restore-file">Backup file (.habk)</label><input type="file" id="backups-restore-file" accept=".habk,application/octet-stream"><p class="settings-help">At most ${Number(d.restore_upload_max_mb)||0} MB.</p></div>`
          +'<div class="form-group"><label for="backups-restore-key">Key or passphrase</label><input type="password" id="backups-restore-key" autocomplete="off" spellcheck="false"><p class="settings-help">Only for a backup made by another server: the key, or passphrase, of the server that made it.</p></div>')
      +'<fieldset class="form-group backup-mail-choice"><legend>Email about everything that ended after the backup was made</legend>'
      +'<label class="backup-choice"><input type="radio" name="backups-mail" value="mark_sent"><span><strong>Treat it as already sent.</strong> No certificate or team report goes out again for events that ended before now.</span></label>'
      +'<label class="backup-choice"><input type="radio" name="backups-mail" value="resend"><span><strong>Send it again.</strong> Everyone in those events gets a new certificate (a new code) by email, and their teams their reports.</span></label></fieldset>'
      +'<div class="backup-actions"><button type="button" class="btn danger" id="backups-restore-btn" data-action="backups-restore-submit">Restore at the next start</button></div>'
      +'<p class="settings-hint" id="backups-restore-result" role="status"></p></div>';
  }
  setSafeHtml(body,html);
}
function _restoreFromLabel(list){
  const b=list.find(x=>x.name===_restoreFrom);
  return b&&b.created_at?fmtDt(b.created_at,'long'):_restoreFrom;
}

async function _post(url,init){
  let r=null,j=null;
  try{ r=await fetch(url,init); j=await r.json().catch(()=>null); }catch(e){ r=null; }
  return {r,j};
}

export async function backupsRun(){
  if(_busy||!adminCan('ops.backup'))return;
  _busy=true;
  try{
    const {r,j}=await _post('/api/admin/backups',{method:'POST',headers:csrfHeaders({'Content-Type':'application/json'}),body:'{}'});
    if(r&&r.status===202)showToast('The backup is being made. It appears in the list when it is done.','success');
    else if(r&&r.ok)showToast(`Backup made (${_size(j&&j.bytes)}).`,'success');
    else showToast((j&&j.error)||'The backup could not be made.','error');
  }finally{ _busy=false; }
  loadBackupsCard();
}

export async function backupsKeyShow(){
  if(_busy||!adminCan('ops.backup'))return;
  _busy=true;
  try{
    const {r,j}=await _post('/api/admin/backups/key/reveal',{method:'POST',headers:csrfHeaders({'Content-Type':'application/json'}),body:'{}'});
    if(!r||!r.ok||!j||!j.key){ showToast((j&&j.error)||'The key could not be shown.','error'); return; }
    _shownKey={key:j.key,fingerprint:j.fingerprint};
  }finally{ _busy=false; }
  if(S._backups)_render(S._backups);
  document.getElementById('backup-key-text')?.focus?.();
}
export function backupsKeyHide(){ _shownKey=null; if(S._backups)_render(S._backups); }
export async function backupsKeyCopy(){
  if(!_shownKey)return;
  const ok=await copyText(_shownKey.key);
  showToast(ok?'Key copied.':'The key could not be copied: select it and copy it yourself.',ok?'success':'error');
}
export function backupsKeyDownload(){
  if(!_shownKey)return;
  const text=`Backup key for ${S.currentPlatformName||'this platform'} (${location.host})\n\n${_shownKey.key}\n\nKeep it somewhere other than the server. It opens this server's backups.\n`;
  downloadBlob(new Blob([text],{type:'text/plain'}),'backup-key.txt');
}
export async function backupsKeySaved(){
  if(_busy||!_shownKey)return;
  _busy=true;
  try{
    const {r,j}=await _post('/api/admin/backups/key/saved',{method:'POST',headers:csrfHeaders({'Content-Type':'application/json'}),body:JSON.stringify({fingerprint:_shownKey.fingerprint})});
    if(!r||!r.ok){ showToast((j&&j.error)||'That could not be recorded.','error'); return; }
    _shownKey=null;
    showToast('Recorded: the key is saved.','success');
  }finally{ _busy=false; }
  refreshAdminBanners();
  await loadBackupsCard();
  document.querySelector('[data-action="backups-key-show"]')?.focus();
}

export async function backupsDownload(btn){
  const name=btn&&btn.dataset.name;
  if(!name||!adminCan('ops.backup'))return;
  let r=null;
  try{ r=await fetch(`/api/admin/backups/${encodeURIComponent(name)}/download`,{cache:'no-store'}); }catch(e){ r=null; }
  if(!r||!r.ok){ showToast('The backup could not be downloaded.','error'); return; }
  downloadBlob(await r.blob(),name);
}

export function backupsRestorePick(btn){
  _restoreFrom=btn&&btn.dataset.name||null;
  if(S._backups)_render(S._backups);
  document.getElementById('backups-restore-heading')?.scrollIntoView({block:'nearest'});
  document.querySelector('input[name="backups-mail"]')?.focus();
}
export function backupsRestoreFile(){
  _restoreFrom=null;
  if(S._backups)_render(S._backups);
  document.getElementById('backups-restore-file')?.focus();
}

export async function backupsRestoreSubmit(){
  if(_busy||!adminCan('ops.backup'))return;
  const out=document.getElementById('backups-restore-result');
  const say=(t)=>{ if(out)out.textContent=t; };
  const mail=document.querySelector('input[name="backups-mail"]:checked')?.value;
  const file=_restoreFrom?null:document.getElementById('backups-restore-file')?.files?.[0];
  if(!_restoreFrom&&!file){ say('Choose a backup file first.'); document.getElementById('backups-restore-file')?.focus(); return; }
  if(!mail){ say('Choose what happens to email first.'); document.querySelector('input[name="backups-mail"]')?.focus(); return; }
  const ok=await showModal({title:'Restore this backup?',
    message:'At the next start, <strong>all of this server’s data is replaced</strong> by the backup: accounts, events, answers and attachments. What happened after the backup was made is lost from the platform (it stays on the server, in the replaced- folder). Everyone is signed out.',
    confirmText:'Restore at the next start',confirmClass:'danger'});
  if(!ok)return;
  _busy=true;
  say(file?'Uploading and checking the backup…':'Checking the backup…');
  try{
    let res;
    if(file){
      const fd=new FormData();
      fd.append('confirm','restore'); fd.append('mail_choice',mail);
      const key=document.getElementById('backups-restore-key')?.value||'';
      if(key)fd.append('key',key);
      fd.append('file',file,file.name);
      res=await _post('/api/admin/backups/restore',{method:'POST',headers:csrfHeaders({}),body:fd});
    }else{
      res=await _post(`/api/admin/backups/${encodeURIComponent(_restoreFrom)}/restore`,{method:'POST',headers:csrfHeaders({'Content-Type':'application/json'}),body:JSON.stringify({confirm:'restore',mail_choice:mail})});
    }
    if(!res.r||!res.r.ok){ say((res.j&&res.j.error)||'The backup could not be checked. Nothing was changed.'); return; }
    _restoreFrom=null;
    showToast('The backup is checked. It replaces the data at the next start.','success');
  }finally{ _busy=false; }
  refreshAdminBanners();
  await loadBackupsCard();
  document.getElementById('backups-restore-heading')?.scrollIntoView({block:'nearest'});
  (document.querySelector('[data-action="backups-restart"]')||document.querySelector('[data-action="backups-restore-cancel"]'))?.focus();
}

export async function backupsRestoreCancel(){
  if(_busy||!adminCan('ops.backup'))return;
  const ok=await showModal({title:'Cancel the restore?',message:'The server keeps its current data at the next start.',confirmText:'Cancel the restore',confirmClass:'',cancelText:'Keep it'});
  if(!ok)return;
  _busy=true;
  try{
    const {r,j}=await _post('/api/admin/backups/restore',{method:'DELETE',headers:csrfHeaders({})});
    if(!r||!r.ok){ showToast((j&&j.error)||'The restore could not be cancelled.','error'); return; }
    showToast('The restore is cancelled.','success');
  }finally{ _busy=false; }
  refreshAdminBanners();
  await loadBackupsCard();
}
export function backupsRestart(){ recoveryRestart(); }

/** The header banner's button: Settings → Backups. */
export function openBackupsSettings(){
  const btn=document.querySelector('[data-action="admin-tab"][data-tab-id="admin-settings-tab"]');
  if(!btn)return;
  selectSettingsSection('backups');
  btn.click();
}

export function initBackupsAdmin(){
  registerHelpTips({
    'settings.backups':'Copies of all the platform’s data (accounts, events, answers and attachments), made on a schedule and on demand, encrypted by default. A superadmin can download one, keep the key that opens them, and restore one: the restore replaces the data at the next start.',
  });
}
