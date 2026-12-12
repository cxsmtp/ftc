"use strict";

// ── One matcher for every challenge search an organiser types into ───────────
//
// The Question bank, the workspace "Add from bank" dialog and the event /
// template editor's challenge picker all answer "which challenges did I mean?".
// Each used to carry its own filter, and they disagreed: the editor matched the
// TITLE only, so typing a tag (`public-domain`, `needs:docker`, a category) found
// nothing there while the library found it. One function, imported by all three.
//
// THE RULE: the query is split on whitespace and EVERY word must appear
// (case-insensitively, as a substring) in at least one of the challenge's fields:
// its title, difficulty, topic and every tag. A category is the tag
// `category:<name>`, so typing either `web` or `category:web` finds it. Callers may pass further
// fields (answer type, author, event names) through `extra`. Plain substring
// tests only: the typed text never becomes a regular expression.

// ── One test for "is this a qualifying challenge?" ───────────────────────────
// A qualifying challenge is an ordinary challenge tagged `qualifying:<key>`
// (lib/qualifying.js); an organiser's screen knows one only by that tag (a
// participant gets the boolean `qualifying` instead). The Analytics filters, the
// template editor's picker, the workspace Overview and View as participant
// all ask these two, so no screen can disagree about which challenge is one.

/** A qualifying challenge's tag, `qualifying:<key>` (lib/qualifying.js). */
export function isQualifyingTag(tag) {
  return String(tag == null ? "" : tag).toLowerCase().startsWith("qualifying:");
}

/** A qualifying challenge: one carrying a `qualifying:` tag. The server leaves
 *  it out of everything that counts or scores, Analytics included. */
export function isQualifyingTask(t) {
  return ((t && t.tags) || []).some(isQualifyingTag);
}

// ── The bank and an event's own questions (lib/event-copies.js) ─────────────
// A row of GET /api/admin/tasks is a BANK question (`owner_competition_id`
// null) or an event's OWN question (that event's id). A bank row lists every
// event holding a copy of it in `competitions[]`, its entry naming the copy as
// `copy_id`. Every organiser list picks its rows through these, so no screen
// shows one event's question as part of the library or of another event.

/** A bank (library) question. */
export function isBankTask(t) { return !!t && !t.owner_competition_id; }

/** The library: bank questions only. */
export function bankTasks(tasks) { return (tasks || []).filter(isBankTask); }

/** Event `compId`'s workspace list: its own questions, then the bank questions
 *  it holds no copy of (the rest of the library, to add from). */
export function workspaceTasks(tasks, compId) {
  return (tasks || []).filter(t => t && (t.owner_competition_id
    ? t.owner_competition_id === compId
    : !(t.competitions || []).some(c => c.id === compId && c.copy_id)));
}

/** An assign picker for event `compId`: bank questions (ticked when the event
 *  holds a copy), plus the event's own questions no listed bank question stands for. */
export function pickerTasks(tasks, compId) {
  const all = tasks || [];
  const bankIds = new Set(all.filter(isBankTask).map(t => t.id));
  return all.filter(t => t && (isBankTask(t) || (t.owner_competition_id === compId && !bankIds.has(t.copied_from_task_id))));
}

/** The words of a query, lower-cased. Empty for a blank query. */
export function taskQueryTerms(q) {
  return String(q == null ? "" : q).toLowerCase().trim().split(/\s+/).filter(Boolean);
}

/**
 * Does challenge `t` match query `q`? `extra(t)` may return more values to
 * search (the library adds answer type, status, author and event names).
 */
export function taskMatchesQuery(t, q, extra) {
  const terms = taskQueryTerms(q);
  if (!terms.length) return true;
  const fields = [t && t.title, t && t.difficulty, t && t.topic_name, ...((t && t.tags) || []), ...(extra ? (extra(t) || []) : [])]
    .filter(v => v !== null && v !== undefined && v !== "")
    .map(v => String(v).toLowerCase());
  return terms.every(term => fields.some(f => f.includes(term)));
}


// ── THE CREATE FORM'S SUGGESTED QUESTIONS (template cleanup, 11 Dec 2026) ────
//
// The recommended setup offers `n` bank questions picked from the pool the
// server answers (`GET /api/admin/tasks/suggestions`: already fit for the event
// type and ordered easy, medium, hard, then title). One per topic where the
// bank allows it, spread from easy to hard; a question with no topic counts as
// a topic of its own. Pure: the form and its lock both call these.
const _SUGGEST_LEVELS = ['easy', 'medium', 'hard'];
const _suggestTopicKey = (q) => (q && q.topic_id) ? 't:' + q.topic_id : 'q:' + (q && q.id);
const _suggestLevel = (q) => { const i = _SUGGEST_LEVELS.indexOf(q && q.difficulty); return i < 0 ? _SUGGEST_LEVELS.length : i; };

/** The difficulty each of `n` places aims for, easy first and hard last. */
export function suggestTargets(n) {
  if (n <= 0) return [];
  if (n === 1) return ['medium'];
  return Array.from({ length: n }, (_, i) => _SUGGEST_LEVELS[Math.round(i * (_SUGGEST_LEVELS.length - 1) / (n - 1))]);
}

/** Pick `n` questions from `pool`: distinct topics first, then any; returned easy to hard. */
export function pickSuggested(pool, n = 4) {
  const list = Array.isArray(pool) ? pool.filter(q => q && q.id) : [];
  const chosen = [];
  const used = new Set();
  const taken = new Set();
  const take = (q) => { chosen.push(q); taken.add(q.id); used.add(_suggestTopicKey(q)); };
  // Each place takes the question nearest its difficulty whose topic is not yet
  // used; a bank without enough topics then fills the rest by difficulty alone.
  for (const want of suggestTargets(Math.min(n, list.length))) {
    const w = _SUGGEST_LEVELS.indexOf(want);
    let best = null;
    for (const q of list) {
      if (taken.has(q.id) || used.has(_suggestTopicKey(q))) continue;
      if (!best || Math.abs(_suggestLevel(q) - w) < Math.abs(_suggestLevel(best) - w)) best = q;
    }
    if (best) take(best);
  }
  for (const q of list) { if (chosen.length >= Math.min(n, list.length)) break; if (!taken.has(q.id)) take(q); }
  return chosen.sort((a, b) => _suggestLevel(a) - _suggestLevel(b) || list.indexOf(a) - list.indexOf(b));
}

/**
 * The question that replaces `chosen[index]` on a Swap: the next one in the
 * pool after it (wrapping) that is not already chosen, preferring one of the
 * same difficulty whose topic no other chosen question has. Null when the pool
 * holds nothing else.
 */
export function swapSuggested(pool, chosen, index) {
  const list = Array.isArray(pool) ? pool.filter(q => q && q.id) : [];
  const cur = chosen[index];
  if (!cur) return null;
  const takenIds = new Set(chosen.map(q => q.id));
  const otherTopics = new Set(chosen.filter((_, i) => i !== index).map(_suggestTopicKey));
  const start = Math.max(0, list.findIndex(q => q.id === cur.id));
  const order = list.slice(start + 1).concat(list.slice(0, start + 1)).filter(q => !takenIds.has(q.id));
  const tests = [
    q => q.difficulty === cur.difficulty && !otherTopics.has(_suggestTopicKey(q)),
    q => !otherTopics.has(_suggestTopicKey(q)),
    q => q.difficulty === cur.difficulty,
    () => true,
  ];
  for (const t of tests) { const hit = order.find(t); if (hit) return hit; }
  return null;
}
