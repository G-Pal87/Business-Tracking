// Notes (js/modules/notes.js): free notes, reminders and "expenses to record".
//
// A note is an ordinary synced record in state.db.notes, so it travels in the
// encrypted database like everything else:
//   { id, kind: 'note' | 'expense', title, body (simple Markdown), tags: [],
//     pinned, archived, done, doneAt, remindOn: 'YYYY-MM-DD' | '',
//     ownerId (users.id), shared (true = everyone sees it),
//     links: [{ collection, id }],               // records it is about
//     expense: { amount, currency, date, propertyId, vendorId, category },
//     expenseId }                                // set once it was recorded
//
// Private notes are hidden from other users in the app. All users share one
// encryption key, so this is "hidden", not separately encrypted (Notes page
// says so).
import { state } from './state.js';
import { listActive, byId, derivedCache, memoGet } from './data.js';
import { todayYmd, addDaysYmd } from './dates.js';

export const NOTE_COLLECTION = 'notes';
export const LINKABLE = {
  properties: 'Property', tenants: 'Tenant', payments: 'Payment', expenses: 'Expense',
  invoices: 'Invoice', vendors: 'Vendor', clients: 'Client'
};

const me = () => state.session?.userId || '';

// Visible to the signed-in user: shared, their own, or from before owners
// were recorded.
export function canSee(n, userId = me()) {
  if (!n || n.deletedAt) return false;
  return n.shared === true || !n.ownerId || n.ownerId === userId;
}
export const isMine = (n, userId = me()) => !!n && (!n.ownerId || n.ownerId === userId);

const _visCache = derivedCache([NOTE_COLLECTION], () => me());
export function visibleNotes() {
  return memoGet(_visCache(), 'all', () => listActive(NOTE_COLLECTION).filter(n => canSee(n)));
}

export const isExpenseNote = n => n?.kind === 'expense';
// An expense still to be entered.
export const isOpenExpense = n => isExpenseNote(n) && !n.expenseId && !n.done && !n.archived;
// A reminder that is due (today or earlier) and not dealt with yet.
export const isDueReminder = (n, today = todayYmd()) => !n.done && !n.archived && !!n.remindOn && n.remindOn <= today;

// What Home's "To do" lists: every expense still to record (whatever its
// reminder date — the note itself is the reminder) and plain notes whose
// reminder date has come.
export function notesToDo(today = todayYmd()) {
  return visibleNotes()
    .filter(n => isOpenExpense(n) || (!isExpenseNote(n) && isDueReminder(n, today)))
    .sort((a, b) => (a.remindOn || a.expense?.date || '9').localeCompare(b.remindOn || b.expense?.date || '9') || (a.createdAt || 0) - (b.createdAt || 0));
}
// Reminders coming up after today, within `days` (Home's "This week").
export function upcomingReminders(today = todayYmd(), days = 7) {
  const end = addDaysYmd(today, days - 1);
  return visibleNotes().filter(n => !n.done && !n.archived && !isOpenExpense(n) && n.remindOn && n.remindOn > today && n.remindOn <= end);
}
export const notesBadgeCount = (today = todayYmd()) => notesToDo(today).length;

export function notesLinkedTo(collection, id) {
  return visibleNotes().filter(n => (n.links || []).some(l => l.collection === collection && l.id === id))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export function noteTitle(n) {
  const t = String(n?.title || '').trim();
  if (t) return t;
  const first = String(n?.body || '').split('\n').map(s => s.replace(/^\s*(#+|[-*]\s*(\[[ xX]\])?)\s*/, '').trim()).find(Boolean);
  if (first) return first.length > 80 ? first.slice(0, 79) + '…' : first;
  return isExpenseNote(n) ? 'Expense to record' : 'Untitled note';
}

export function normaliseTags(input) {
  const list = Array.isArray(input) ? input : String(input || '').split(',');
  const out = [];
  for (const t of list) {
    const v = String(t || '').trim().replace(/^#/, '').toLowerCase().replace(/\s+/g, '-').slice(0, 30);
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}
export function allTags() {
  const m = new Map();
  for (const n of visibleNotes()) for (const t of n.tags || []) m.set(t, (m.get(t) || 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([t]) => t);
}

// A link's display name, or null when the record is gone.
export function linkLabel(l) {
  const r = l && byId(l.collection, l.id);
  if (!r || r.deletedAt) return null;
  const prop = id => byId('properties', id)?.name || '';
  switch (l.collection) {
    case 'payments': return `Payment · ${r.guestName || byId('tenants', r.tenantId)?.name || prop(r.propertyId) || r.date || ''}`.trim();
    case 'expenses': return `Expense · ${r.description || r.vendor || r.date || ''}`.trim();
    case 'invoices': return `Invoice #${r.number || '—'}`;
    default: return r.name || r.title || LINKABLE[l.collection] || l.collection;
  }
}

// Text the Notes search and the global search look in.
export function noteHaystack(n) {
  const links = (n.links || []).map(linkLabel).filter(Boolean).join(' ');
  const ex = n.expense || {};
  return [n.title, n.body, (n.tags || []).map(t => '#' + t).join(' '), links,
    ex.amount ? String(ex.amount) : '', ex.propertyId ? byId('properties', ex.propertyId)?.name : '',
    ex.vendorId ? byId('vendors', ex.vendorId)?.name : ''].filter(Boolean).join(' ').toLowerCase();
}

// Expense form defaults from an "expense to record" note.
export function expenseDefaultsFrom(n) {
  const ex = n.expense || {};
  const d = {};
  if (Number(ex.amount) > 0) d.amount = Number(ex.amount);
  if (ex.currency) d.currency = ex.currency;
  d.date = ex.date || todayYmd();
  const linkedProp = (n.links || []).find(l => l.collection === 'properties' && byId('properties', l.id))?.id;
  if (ex.propertyId || linkedProp) d.propertyId = ex.propertyId || linkedProp;
  if (ex.vendorId && byId('vendors', ex.vendorId)) d.vendorId = ex.vendorId;
  if (ex.category) d.category = ex.category;
  const desc = String(n.title || '').trim() || noteTitle(n);
  d.description = desc === 'Expense to record' ? '' : desc;
  return d;
}

// ── Checklists ───────────────────────────────────────────────────────────────
const CHECK_RE = /^(\s*[-*]\s*)\[( |x|X)\]/;
export function checklistProgress(body) {
  let done = 0, total = 0;
  for (const line of String(body || '').split('\n')) {
    const m = CHECK_RE.exec(line);
    if (!m) continue;
    total++;
    if (m[2] !== ' ') done++;
  }
  return { done, total };
}
// Ticks / unticks the `index`-th checklist item (0-based) and returns the new body.
export function toggleChecklistItem(body, index) {
  let i = -1;
  return String(body || '').split('\n').map(line => {
    const m = CHECK_RE.exec(line);
    if (!m || ++i !== index) return line;
    return line.replace(CHECK_RE, `${m[1]}[${m[2] === ' ' ? 'x' : ' '}]`);
  }).join('\n');
}

// ── Simple Markdown ──────────────────────────────────────────────────────────
// Blocks: # / ## / ### headings, "- " / "* " bullets, "- [ ] " / "- [x] "
// checklist items, "1. " numbered items, blank-line separated paragraphs.
// Inline: **bold**, *italic* / _italic_, `code`, http(s) links. Parsed to plain
// tokens — the page builds DOM nodes from them, never HTML strings.
export function parseInline(text) {
  const out = [];
  const re = /(\*\*([^*]+)\*\*|`([^`]+)`|\*([^*\s][^*]*)\*|(^|[\s(])_([^_\s][^_]*)_(?=$|[\s).,!?])|(https?:\/\/[^\s<>()]+[^\s<>().,!?;:'"]))/g;
  let last = 0, m;
  const s = String(text || '');
  while ((m = re.exec(s))) {
    let start = m.index;
    if (m[5] !== undefined && m[6] !== undefined) start += m[5].length;   // keep the space before _italic_
    if (start > last) out.push({ t: 'text', v: s.slice(last, start) });
    if (m[2] !== undefined) out.push({ t: 'b', v: m[2] });
    else if (m[3] !== undefined) out.push({ t: 'code', v: m[3] });
    else if (m[4] !== undefined) out.push({ t: 'i', v: m[4] });
    else if (m[6] !== undefined) out.push({ t: 'i', v: m[6] });
    else if (m[7] !== undefined) out.push({ t: 'link', v: m[7] });
    last = re.lastIndex;
  }
  if (last < s.length) out.push({ t: 'text', v: s.slice(last) });
  return out;
}
export function parseMarkdown(text) {
  const blocks = [];
  let para = [];
  let check = -1;
  const flush = () => { if (para.length) { blocks.push({ type: 'p', inline: parseInline(para.join('\n')) }); para = []; } };
  for (const raw of String(text || '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.replace(/\s+$/, '');
    let m;
    if (!line.trim()) { flush(); continue; }
    if ((m = /^(#{1,3})\s+(.*)$/.exec(line))) { flush(); blocks.push({ type: 'h', level: m[1].length, inline: parseInline(m[2]) }); continue; }
    if ((m = /^\s*[-*]\s*\[( |x|X)\]\s?(.*)$/.exec(line))) { flush(); blocks.push({ type: 'check', checked: m[1] !== ' ', index: ++check, inline: parseInline(m[2]) }); continue; }
    if ((m = /^\s*[-*•]\s+(.*)$/.exec(line))) { flush(); blocks.push({ type: 'li', inline: parseInline(m[1]) }); continue; }
    if ((m = /^\s*(\d+)[.)]\s+(.*)$/.exec(line))) { flush(); blocks.push({ type: 'ol', n: Number(m[1]), inline: parseInline(m[2]) }); continue; }
    para.push(line);
  }
  flush();
  return blocks;
}

// ── Linked notes on other pages ──────────────────────────────────────────────
// Fills `container` with the notes linked to a record (loaded through the
// router's own descriptor — the same module instance as the Notes page).
// `reopen`: called after a note opened from here is closed (the note's
// dialog replaces the one the block sits in).
export function mountLinkedNotes(container, collection, id, { reopen = null } = {}) {
  if (!container) return;
  import('./router.js')
    .then(router => router.getModules().find(d => d.id === 'notes')?.load?.())
    .then(m => m?.renderLinkedNotes?.(container, collection, id, { reopen }))
    .catch(e => console.warn('[notes] linked notes', e));
}
