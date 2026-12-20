// "HOW TO FIX IT" (v9.9.0): the one drawing of a connection failure the server
// explained (lib/troubleshoot.js: {topic, code, problem, steps[], facts[]}),
// wherever it is shown: Settings' mail server and Checkmarx One cards, the
// header chips' dialog, the notice of a connection the server put back.
//
// Every value is the server's and is escaped here; nothing in it is a secret
// (the server never puts one in). A leaf module: imports only format.js.
import { esc } from './format.js';

/** The box, or '' when there is nothing to explain. `id` names it for aria-describedby. */
export function fixBoxHtml(fix, { id = '', heading = 'How to fix it' } = {}) {
  if (!fix || typeof fix !== 'object' || typeof fix.problem !== 'string') return '';
  const steps = Array.isArray(fix.steps) ? fix.steps.filter(s => typeof s === 'string' && s) : [];
  const facts = Array.isArray(fix.facts) ? fix.facts.filter(f => f && typeof f.label === 'string') : [];
  return `<div class="fix-box"${id ? ` id="${esc(id)}"` : ''} role="note" data-fix-code="${esc(String(fix.code || ''))}">`
    + `<p class="fix-problem">${esc(fix.problem)}</p>`
    + (steps.length ? `<p class="fix-heading">${esc(heading)}</p><ol class="fix-steps">${steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol>` : '')
    + (facts.length ? `<details class="fix-facts"><summary>What was tried</summary><dl>${facts.map(f => `<div><dt>${esc(f.label)}</dt><dd>${esc(String(f.value ?? ''))}</dd></div>`).join('')}</dl></details>` : '')
    + `</div>`;
}
