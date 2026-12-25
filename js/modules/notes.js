// Notes — free notes, reminders and "expenses to record" (js/core/notes.js has
// the data rules). Everyone writes their own notes and can share any of them
// with the other users; private ones are hidden from others.
//
// Page: search, filters (To record · Reminders · Pinned · Mine · Shared ·
// Done · Archived), tag filter, and the notes as cards — pinned first.
// Editor: a dialog that saves as you type (no Save button to forget), with a
// Markdown body (checklists, lists, bold…), tags, a reminder date, links to
// records, and — for an "expense to record" — the amount, date, property and
// vendor, plus "Record expense", which opens the normal expense form filled in
// and marks the note recorded once that expense is saved.
import { state, subscribe } from '../core/state.js';
import { el, openModal, closeModal, toast, confirmDialog, fmtDate, input, select, textarea, button } from '../core/ui.js';
import { listActive, byId, upsert, softDelete, newId, withoutActivityLog, formatMoney } from '../core/data.js';
import { todayYmd, addDaysYmd } from '../core/dates.js';
import { EXPENSE_CATEGORIES, CURRENCIES } from '../core/config.js';
import * as router from '../core/router.js';
import {
  NOTE_COLLECTION, LINKABLE, visibleNotes, isMine, isExpenseNote, isOpenExpense, isDueReminder,
  noteTitle, normaliseTags, allTags, linkLabel, noteHaystack, expenseDefaultsFrom,
  checklistProgress, toggleChecklistItem, parseMarkdown, notesLinkedTo
} from '../core/notes.js';

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'record', label: 'To record' },
  { key: 'reminders', label: 'Reminders' },
  { key: 'pinned', label: 'Pinned' },
  { key: 'mine', label: 'Mine' },
  { key: 'shared', label: 'Shared' },
  { key: 'done', label: 'Done' },
  { key: 'archived', label: 'Archived' }
];
const LS_FILTER = 'bt.notes.filter';
let _container = null;
let _q = '';
let _tag = '';
let _filter = (() => { try { return localStorage.getItem(LS_FILTER) || 'all'; } catch { return 'all'; } })();

const userName = id => byId('users', id)?.name || byId('users', id)?.username || '';
const loadRoute = id => router.getModules().find(d => d.id === id)?.load?.();

// ── Markdown → DOM (text nodes only, never innerHTML) ────────────────────────
function inlineNodes(tokens) {
  return tokens.map(t => {
    if (t.t === 'b') return el('strong', {}, t.v);
    if (t.t === 'i') return el('em', {}, t.v);
    if (t.t === 'code') return el('code', {}, t.v);
    if (t.t === 'link') return el('a', { href: t.v, target: '_blank', rel: 'noopener noreferrer', onclick: e => e.stopPropagation() }, t.v);
    return document.createTextNode(t.v);
  });
}
// onToggle(index): a checklist box was clicked (null = read-only boxes).
export function renderMarkdown(body, { onToggle = null, limit = 0 } = {}) {
  const wrap = el('div', { class: 'note-md' });
  let blocks = parseMarkdown(body);
  const more = limit && blocks.length > limit;
  if (more) blocks = blocks.slice(0, limit);
  let list = null, listType = '';
  const listFor = type => {
    if (list && listType === type) return list;
    list = el(type === 'ol' ? 'ol' : 'ul', { class: type === 'check' ? 'note-checklist' : '' });
    listType = type;
    wrap.appendChild(list);
    return list;
  };
  for (const b of blocks) {
    if (b.type === 'li' || b.type === 'ol' || b.type === 'check') {
      const ul = listFor(b.type);
      if (b.type === 'check') {
        const box = el('input', { type: 'checkbox', 'aria-label': 'Done' });
        box.checked = b.checked;
        if (onToggle) box.addEventListener('click', e => { e.stopPropagation(); onToggle(b.index); });
        else box.disabled = true;
        ul.appendChild(el('li', { class: b.checked ? 'checked' : '' }, el('label', { onclick: e => e.stopPropagation() }, box, el('span', {}, ...inlineNodes(b.inline)))));
      } else ul.appendChild(el('li', {}, ...inlineNodes(b.inline)));
      continue;
    }
    list = null; listType = '';
    if (b.type === 'h') wrap.appendChild(el(`h${Math.min(6, b.level + 2)}`, { class: 'note-h' }, ...inlineNodes(b.inline)));
    else wrap.appendChild(el('p', {}, ...inlineNodes(b.inline)));
  }
  if (more) wrap.appendChild(el('div', { class: 'note-more' }, '…'));
  return wrap;
}

// ── Saving ───────────────────────────────────────────────────────────────────
function saveNote(n, { log = true } = {}) {
  const run = () => upsert(NOTE_COLLECTION, n);
  return log ? run() : withoutActivityLog(run);
}
function patchNote(id, patch) {
  const n = byId(NOTE_COLLECTION, id);
  if (!n) return null;
  const next = { ...n, ...patch };
  for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
  return saveNote(next);
}
export function newNote(defaults = {}) {
  return {
    id: newId('note'), kind: 'note', title: '', body: '', tags: [], pinned: false, archived: false, done: false,
    remindOn: '', ownerId: state.session?.userId || '', shared: false, links: [], ...defaults
  };
}

// ── Opening linked records ───────────────────────────────────────────────────
const ROUTE_OF = { properties: 'properties', tenants: 'tenants', payments: 'payments', expenses: 'expenses', invoices: 'invoices', vendors: 'vendors', clients: 'clients' };
async function openLinked(l) {
  const route = ROUTE_OF[l.collection];
  if (!route) return;
  closeModal();
  router.navigate(route);
  const m = await loadRoute(route).catch(() => null);
  const r = byId(l.collection, l.id);
  setTimeout(() => {
    try {
      if (l.collection === 'properties' && m?.openDetail) m.openDetail(l.id);
      else if (l.collection === 'clients' && m?.openDetail) m.openDetail(l.id);
      else if (l.collection === 'expenses' && m?.openExpenseForm) m.openExpenseForm(l.id);
      else if (l.collection === 'payments' && m?.openPaymentForm && r) m.openPaymentForm(r);
      else if (l.collection === 'invoices' && m?.openPreview) m.openPreview(l.id);
    } catch (e) { console.warn('[notes] open link', e); }
  }, 150);
}

// Records to link: a quick search over the linkable collections.
function searchRecords(q, exclude) {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const out = [];
  for (const collection of Object.keys(LINKABLE)) {
    for (const r of listActive(collection)) {
      if (exclude.has(`${collection}:${r.id}`)) continue;
      const label = linkLabel({ collection, id: r.id });
      if (!label) continue;
      const hay = [label, r.address, r.city, r.email, r.phone, r.number, r.confirmationCode, r.amount, r.date].filter(Boolean).join(' ').toLowerCase();
      if (words.every(w => hay.includes(w))) out.push({ collection, id: r.id, label, date: r.date || r.issueDate || '' });
    }
  }
  const rank = { properties: 0, tenants: 1, vendors: 2, clients: 3, invoices: 4, expenses: 5, payments: 6 };
  return out.sort((a, b) => rank[a.collection] - rank[b.collection] || (b.date || '').localeCompare(a.date || '')).slice(0, 12);
}

// ── Recording the expense ────────────────────────────────────────────────────
export async function recordExpense(noteId, after) {
  const n = byId(NOTE_COLLECTION, noteId);
  if (!n) return;
  const m = await loadRoute('expenses').catch(() => null);
  if (!m?.openExpenseForm) { toast('Expenses are not available', 'warning'); return; }
  closeModal();
  setTimeout(() => m.openExpenseForm(expenseDefaultsFrom(n), {
    onSave: saved => {
      const cur = byId(NOTE_COLLECTION, noteId);
      if (cur && saved?.id) {
        const links = (cur.links || []).filter(l => !(l.collection === 'expenses' && l.id === saved.id));
        links.push({ collection: 'expenses', id: saved.id });
        patchNote(noteId, { expenseId: saved.id, done: true, doneAt: Date.now(), links });
        toast('Expense recorded — note marked done', 'success');
      }
      if (after) after(); else if (state.ui.currentRoute !== 'notes') router.navigate('notes');
    }
  }), 220);
}

// ── Editor ───────────────────────────────────────────────────────────────────
// Saves as you type (debounced) and when closed. The first save of an editing
// session goes into the change history; the rest of that session doesn't, so
// typing a long note isn't dozens of history entries.
export function openNoteEditor(noteOrDefaults = {}, { onClose } = {}) {
  const existing = noteOrDefaults.id ? byId(NOTE_COLLECTION, noteOrDefaults.id) : null;
  if (existing && !isMine(existing) && !existing.shared) { toast('This note is private', 'warning'); return; }
  const n = existing ? structuredClone(existing) : newNote(noteOrDefaults);
  const isNew = !existing;
  let stored = !isNew;                       // a new note is stored once it has content
  let loggedThisSession = false;
  let timer = null;
  let leaving = false;                        // closed to open something else — skip onClose
  const ownNote = isMine(n);

  const hasContent = () => !!(n.title.trim() || n.body.trim() || (isExpenseNote(n) && Number(n.expense?.amount) > 0) || n.links.length);
  const save = () => {
    clearTimeout(timer); timer = null;
    if (!stored && !hasContent()) return;
    n.tags = normaliseTags(n.tags);
    saveNote(structuredClone(n), { log: !loggedThisSession });
    loggedThisSession = true;
    stored = true;
    savedLabel.textContent = 'Saved';
  };
  const changed = () => { savedLabel.textContent = 'Saving…'; clearTimeout(timer); timer = setTimeout(save, 700); };

  const form = el('div', { class: 'note-editor', 'data-no-dirty': '' });   // saves itself — never "discard changes?"

  // Kind
  const kindBtns = el('div', { class: 'note-seg', role: 'group', 'aria-label': 'Type' });
  const exBox = el('div', { class: 'note-expense' });
  const setKind = k => {
    n.kind = k;
    if (k === 'expense' && !n.expense) n.expense = { amount: '', currency: 'EUR', date: todayYmd(), propertyId: '', vendorId: '', category: 'maintenance' };
    [...kindBtns.children].forEach(b => b.setAttribute('aria-pressed', String(b.dataset.kind === k)));
    exBox.style.display = k === 'expense' ? '' : 'none';
    recordBtn.style.display = k === 'expense' && !n.expenseId ? '' : 'none';
  };
  for (const [k, label] of [['note', 'Note'], ['expense', 'Expense to record']]) {
    kindBtns.appendChild(el('button', { type: 'button', class: 'btn sm', 'data-kind': k, onclick: () => { setKind(k); if (k === 'expense') buildExpense(); changed(); } }, label));
  }

  const titleI = input({ value: n.title, placeholder: 'Title', 'aria-label': 'Title', class: 'input note-title-input' });
  titleI.addEventListener('input', () => { n.title = titleI.value; changed(); });

  // Expense details
  function buildExpense() {
    exBox.innerHTML = '';
    const ex = n.expense || (n.expense = {});
    const amt = input({ type: 'number', step: '0.01', min: '0', inputmode: 'decimal', value: ex.amount ?? '', placeholder: '0.00', 'aria-label': 'Amount' });
    amt.addEventListener('input', () => { ex.amount = amt.value === '' ? '' : Number(amt.value); changed(); });
    const cur = select(CURRENCIES, ex.currency || 'EUR', { 'aria-label': 'Currency' });
    cur.addEventListener('change', () => { ex.currency = cur.value; changed(); });
    const date = input({ type: 'date', value: ex.date || '', 'aria-label': 'Date paid' });
    date.addEventListener('change', () => { ex.date = date.value; changed(); });
    const props = [{ value: '', label: 'Company / no property' }, ...listActive('properties').filter(p => p.status !== 'sold' || p.id === ex.propertyId).map(p => ({ value: p.id, label: p.name }))];
    const prop = select(props, ex.propertyId || '', { 'aria-label': 'Property' });
    prop.addEventListener('change', () => { ex.propertyId = prop.value; changed(); });
    const vendors = [{ value: '', label: 'Vendor (optional)' }, ...listActive('vendors').map(v => ({ value: v.id, label: v.name }))];
    const ven = select(vendors, ex.vendorId || '', { 'aria-label': 'Vendor' });
    ven.addEventListener('change', () => { ex.vendorId = ven.value; changed(); });
    const cats = Object.entries(EXPENSE_CATEGORIES).filter(([k]) => k !== 'owner_rent').map(([value, m]) => ({ value, label: m.label }));
    const cat = select(cats, ex.category || 'maintenance', { 'aria-label': 'Category' });
    cat.addEventListener('change', () => { ex.category = cat.value; changed(); });
    exBox.append(
      el('div', { class: 'note-ex-grid' },
        el('label', { class: 'note-field' }, el('span', {}, 'Amount'), el('div', { class: 'note-amount' }, amt, cur)),
        el('label', { class: 'note-field' }, el('span', {}, 'Paid on'), date),
        el('label', { class: 'note-field' }, el('span', {}, 'Property'), prop),
        el('label', { class: 'note-field' }, el('span', {}, 'Category'), cat),
        el('label', { class: 'note-field' }, el('span', {}, 'Vendor'), ven)),
      n.expenseId && byId('expenses', n.expenseId)
        ? el('div', { class: 'note-recorded' }, '✓ Recorded as an expense · ',
          el('button', { type: 'button', class: 'linkish', onclick: () => { save(); leaving = true; openLinked({ collection: 'expenses', id: n.expenseId }); } }, 'Open expense'))
        : el('div', { class: 'note-hint' }, 'Stays in Home → To do until you record it.'));
  }

  // Body + toolbar + preview
  const bodyT = textarea({ rows: 8, placeholder: 'Write here… use "- [ ] " for a checklist', 'aria-label': 'Note', class: 'textarea note-body-input' });
  bodyT.value = n.body;
  bodyT.addEventListener('input', () => { n.body = bodyT.value; changed(); });
  const insertAtLines = prefix => {
    const s = bodyT.selectionStart, e = bodyT.selectionEnd, v = bodyT.value;
    const ls = v.lastIndexOf('\n', s - 1) + 1;
    const le = v.indexOf('\n', e); const end = le === -1 ? v.length : le;
    const lines = v.slice(ls, end).split('\n').map(l => (l.startsWith(prefix) ? l.slice(prefix.length) : prefix + l));
    bodyT.value = v.slice(0, ls) + lines.join('\n') + v.slice(end);
    bodyT.focus(); n.body = bodyT.value; changed();
  };
  const wrapSel = mark => {
    const s = bodyT.selectionStart, e = bodyT.selectionEnd, v = bodyT.value;
    bodyT.value = v.slice(0, s) + mark + v.slice(s, e) + mark + v.slice(e);
    bodyT.setSelectionRange(s + mark.length, e + mark.length);
    bodyT.focus(); n.body = bodyT.value; changed();
  };
  const preview = el('div', { class: 'note-preview', hidden: '' });
  const previewBtn = button('Preview', { variant: 'sm ghost' });
  previewBtn.onclick = () => {
    const show = preview.hidden;
    preview.hidden = !show; bodyT.hidden = show;
    previewBtn.textContent = show ? 'Edit' : 'Preview';
    if (show) { preview.innerHTML = ''; preview.appendChild(renderMarkdown(n.body, { onToggle: i => { n.body = toggleChecklistItem(n.body, i); bodyT.value = n.body; changed(); previewBtn.click(); previewBtn.click(); } })); }
  };
  const tb = (label, title, fn) => el('button', { type: 'button', class: 'btn sm ghost', title, 'aria-label': title, onclick: fn }, label);
  const toolbar = el('div', { class: 'note-toolbar' },
    tb('☐', 'Checklist', () => insertAtLines('- [ ] ')), tb('•', 'Bullet list', () => insertAtLines('- ')),
    tb('B', 'Bold', () => wrapSel('**')), tb('H', 'Heading', () => insertAtLines('## ')), el('span', { class: 'spacer' }), previewBtn);

  // Tags
  const tagI = input({ value: (n.tags || []).join(', '), placeholder: 'e.g. maintenance, tax', list: 'note-tags-dl', 'aria-label': 'Tags' });
  tagI.addEventListener('input', () => { n.tags = tagI.value; changed(); });
  const dl = el('datalist', { id: 'note-tags-dl' }, ...allTags().map(t => el('option', { value: t })));

  // Reminder
  const remI = input({ type: 'date', value: n.remindOn || '', 'aria-label': 'Remind me on' });
  const setRem = v => { n.remindOn = v; remI.value = v; if (v && n.done && !isExpenseNote(n)) n.done = false; changed(); };
  remI.addEventListener('change', () => setRem(remI.value));
  const remQuick = el('div', { class: 'note-quick' },
    tb('Tomorrow', 'Remind me tomorrow', () => setRem(addDaysYmd(todayYmd(), 1))),
    tb('Next week', 'Remind me in a week', () => setRem(addDaysYmd(todayYmd(), 7))),
    tb('Clear', 'No reminder', () => setRem('')));

  // Links
  const linksBox = el('div', { class: 'note-links' });
  const linkQ = input({ type: 'search', placeholder: 'Link to a property, tenant, vendor, payment…', 'aria-label': 'Link to a record' });
  const linkRes = el('div', { class: 'note-link-results' });
  const drawLinks = () => {
    linksBox.innerHTML = '';
    for (const l of n.links) {
      const label = linkLabel(l);
      if (!label) continue;
      linksBox.appendChild(el('span', { class: 'note-chip' },
        el('button', { type: 'button', class: 'linkish', onclick: () => { save(); leaving = true; openLinked(l); } }, label),
        el('button', { type: 'button', class: 'note-chip-x', 'aria-label': `Remove link ${label}`, onclick: () => { n.links = n.links.filter(x => x !== l); drawLinks(); changed(); } }, '×')));
    }
  };
  linkQ.addEventListener('input', () => {
    linkRes.innerHTML = '';
    const ex = new Set(n.links.map(l => `${l.collection}:${l.id}`));
    for (const r of searchRecords(linkQ.value, ex)) {
      linkRes.appendChild(el('button', { type: 'button', class: 'note-link-hit', onclick: () => {
        n.links.push({ collection: r.collection, id: r.id });
        linkQ.value = ''; linkRes.innerHTML = ''; drawLinks(); changed();
      } }, el('span', { class: 'muted' }, LINKABLE[r.collection]), ' ', r.label));
    }
  });

  // Sharing
  const shareBox = el('label', { class: 'note-share' });
  if (ownNote) {
    const cb = el('input', { type: 'checkbox' });
    cb.checked = !!n.shared;
    cb.addEventListener('change', () => { n.shared = cb.checked; changed(); });
    shareBox.append(cb, el('span', {}, 'Share with everyone'), el('span', { class: 'note-hint' }, ' — otherwise only you see it'));
  } else shareBox.append(el('span', { class: 'note-hint' }, `Shared by ${userName(n.ownerId) || 'another user'}`));

  const savedLabel = el('span', { class: 'note-saved', 'aria-live': 'polite' }, stored ? 'Saved' : '');

  form.append(
    kindBtns, titleI, exBox, toolbar, bodyT, preview,
    el('div', { class: 'note-meta-grid' },
      el('label', { class: 'note-field' }, el('span', {}, 'Tags'), tagI, dl),
      el('div', { class: 'note-field' }, el('span', {}, 'Remind me on'), remI, remQuick)),
    el('div', { class: 'note-field' }, el('span', {}, 'Linked to'), linksBox, linkQ, linkRes),
    shareBox);

  // Footer
  const recordBtn = button('Record expense', { variant: 'primary' });
  recordBtn.onclick = () => { save(); if (!stored) { toast('Add an amount or a title first', 'info'); return; } leaving = true; recordExpense(n.id, onClose); };
  const doneBtn = button(n.done ? 'Mark not done' : 'Mark done', { variant: 'ghost' });
  doneBtn.onclick = () => { n.done = !n.done; n.doneAt = n.done ? Date.now() : undefined; if (!n.done) delete n.doneAt; save(); close(); };
  const pinBtn = button(n.pinned ? 'Unpin' : 'Pin', { variant: 'ghost' });
  pinBtn.onclick = () => { n.pinned = !n.pinned; pinBtn.textContent = n.pinned ? 'Unpin' : 'Pin'; changed(); };
  const archBtn = button(n.archived ? 'Unarchive' : 'Archive', { variant: 'ghost' });
  archBtn.onclick = () => { n.archived = !n.archived; save(); close(); toast(n.archived ? 'Archived' : 'Back in your notes', 'success'); };
  const delBtn = button('Delete', { variant: 'danger ghost' });
  delBtn.onclick = async () => {
    if (!stored) { close(); return; }
    if (!(await confirmDialog('Move this note to Trash? You can restore it from Settings → Trash.', { title: 'Delete note', okLabel: 'Delete', danger: true }))) return;
    clearTimeout(timer); timer = null;
    softDelete(NOTE_COLLECTION, n.id);
    stored = false; n.title = ''; n.body = ''; n.links = []; n.expense = null;   // nothing left to save on close
    close();
    toast('Note moved to Trash', 'success');
  };
  const closeBtn = button('Close');
  const footer = [delBtn, archBtn, pinBtn, doneBtn, el('span', { class: 'spacer' }), savedLabel, recordBtn, closeBtn];
  if (!ownNote) { delBtn.style.display = 'none'; }

  const { close } = openModal({
    title: isNew ? (n.kind === 'expense' ? 'Expense to record' : 'New note') : (isExpenseNote(n) ? 'Expense to record' : 'Note'),
    body: form, footer, large: true,
    onClose: () => { if (timer) save(); if (!leaving) onClose?.(); }
  });
  closeBtn.onclick = () => { save(); close(); };

  setKind(n.kind || 'note');
  if (n.kind === 'expense') buildExpense();
  drawLinks();
  setTimeout(() => (isNew ? (n.kind === 'expense' ? exBox.querySelector('input') : titleI) : null)?.focus(), 60);
  return { id: n.id };
}

// ── Card ─────────────────────────────────────────────────────────────────────
function noteCard(n, today) {
  const prog = checklistProgress(n.body);
  const ex = n.expense || {};
  const badges = [];
  if (isExpenseNote(n)) {
    badges.push(n.expenseId ? el('span', { class: 'note-badge tone-success' }, '✓ Recorded')
      : el('span', { class: 'note-badge tone-warning' }, `To record${Number(ex.amount) > 0 ? ' · ' + formatMoney(Number(ex.amount), ex.currency || 'EUR') : ''}`));
  }
  if (n.remindOn && !n.done) badges.push(el('span', { class: `note-badge ${isDueReminder(n, today) ? 'tone-danger' : 'tone-info'}` }, `⏰ ${n.remindOn === today ? 'Today' : fmtDate(n.remindOn)}`));
  if (prog.total) badges.push(el('span', { class: 'note-badge' }, `☑ ${prog.done}/${prog.total}`));
  if (n.shared) badges.push(el('span', { class: 'note-badge' }, isMine(n) ? 'Shared' : `From ${userName(n.ownerId) || 'someone'}`));
  else badges.push(el('span', { class: 'note-badge muted' }, '🔒 Private'));
  const links = (n.links || []).map(linkLabel).filter(Boolean);
  const card = el('article', { class: `note-card${n.pinned ? ' pinned' : ''}${n.done ? ' done' : ''}${isOpenExpense(n) ? ' to-record' : ''}`, tabindex: '0', 'data-note': n.id, role: 'button', 'aria-label': noteTitle(n) },
    el('div', { class: 'note-card-head' },
      el('h3', { class: 'note-card-title' }, n.pinned ? el('span', { class: 'note-pin', 'aria-label': 'Pinned' }, '📌 ') : null, noteTitle(n))),
    n.body ? renderMarkdown(n.body, { limit: 6, onToggle: i => patchNote(n.id, { body: toggleChecklistItem(byId(NOTE_COLLECTION, n.id)?.body || n.body, i) }) }) : null,
    el('div', { class: 'note-badges' }, ...badges),
    links.length ? el('div', { class: 'note-card-links' }, '↳ ', links.slice(0, 3).join(' · '), links.length > 3 ? ` +${links.length - 3}` : '') : null,
    (n.tags || []).length ? el('div', { class: 'note-tags' }, ...n.tags.map(t => el('button', { type: 'button', class: 'note-tag', onclick: e => { e.stopPropagation(); _tag = t; draw(); } }, '#' + t))) : null,
    isOpenExpense(n) ? el('div', { class: 'note-card-actions' }, el('button', { type: 'button', class: 'btn sm primary', onclick: e => { e.stopPropagation(); recordExpense(n.id); } }, 'Record expense')) : null);
  const open = () => openNoteEditor(n);
  card.addEventListener('click', open);
  card.addEventListener('keydown', e => { if ((e.key === 'Enter' || e.key === ' ') && e.target === card) { e.preventDefault(); open(); } });
  return card;
}

// ── Page ─────────────────────────────────────────────────────────────────────
function matchesFilter(n, today) {
  switch (_filter) {
    case 'record': return isOpenExpense(n);
    case 'reminders': return !!n.remindOn && !n.done && !n.archived;
    case 'pinned': return n.pinned && !n.archived;
    case 'mine': return isMine(n) && !n.archived;
    case 'shared': return n.shared && !n.archived;
    case 'done': return n.done && !n.archived;
    case 'archived': return n.archived;
    default: return !n.archived && !(n.done && !n.pinned);
  }
}

function draw() {
  if (!_container) return;
  const today = todayYmd();
  const all = visibleNotes();
  const toRecord = all.filter(isOpenExpense).length;
  const due = all.filter(n => !isExpenseNote(n) && isDueReminder(n, today)).length;

  _container.innerHTML = '';
  const root = el('div', { class: 'notes-page' });
  root.appendChild(el('div', { class: 'notes-head' },
    el('div', {},
      el('h1', { class: 'notes-h1' }, 'Notes'),
      el('div', { class: 'notes-sub' }, [toRecord && `${toRecord} expense${toRecord !== 1 ? 's' : ''} to record`, due && `${due} reminder${due !== 1 ? 's' : ''} due`].filter(Boolean).join(' · ') || 'Ideas, to-dos, reminders and expenses you still need to enter')),
    el('div', { class: 'notes-actions' },
      el('button', { type: 'button', class: 'btn', 'data-act': 'new-expense', onclick: () => openNoteEditor({ kind: 'expense' }) }, '+ Expense to record'),
      el('button', { type: 'button', class: 'btn primary', 'data-act': 'new-note', onclick: () => openNoteEditor({}) }, '+ Note'))));

  const search = input({ type: 'search', value: _q, placeholder: 'Search notes', 'aria-label': 'Search notes', class: 'input notes-search' });
  search.addEventListener('input', () => { _q = search.value; drawList(); });
  const tags = allTags();
  const tagSel = tags.length ? select([{ value: '', label: 'All tags' }, ...tags.map(t => ({ value: t, label: '#' + t }))], _tag, { 'aria-label': 'Tag', class: 'select notes-tag' }) : null;
  tagSel?.addEventListener('change', () => { _tag = tagSel.value; draw(); });
  const chips = el('div', { class: 'notes-filters', role: 'tablist', 'aria-label': 'Show' });
  for (const f of FILTERS) {
    const count = f.key === 'record' ? toRecord : 0;
    chips.appendChild(el('button', { type: 'button', role: 'tab', class: 'notes-chip', 'aria-selected': String(_filter === f.key), 'data-filter': f.key,
      onclick: () => { _filter = f.key; try { localStorage.setItem(LS_FILTER, f.key); } catch { /* storage blocked */ } draw(); } },
    f.label, count ? el('span', { class: 'notes-chip-count' }, String(count)) : null));
  }
  root.appendChild(el('div', { class: 'notes-bar' }, search, tagSel, chips));
  if (_tag) root.appendChild(el('div', { class: 'notes-tagline' }, `Tag #${_tag} · `, el('button', { type: 'button', class: 'linkish', onclick: () => { _tag = ''; draw(); } }, 'clear')));

  const grid = el('div', { class: 'notes-grid' });
  root.appendChild(grid);
  root.appendChild(el('div', { class: 'notes-foot' }, '🔒 Private notes are hidden from the other users in the app. Everything is stored encrypted, but all users share one encryption key.'));
  _container.appendChild(root);

  function drawList() {
    const w = _q.toLowerCase().split(/\s+/).filter(Boolean);
    const items = all.filter(n => matchesFilter(n, today) && (!_tag || (n.tags || []).includes(_tag)) && (!w.length || w.every(x => noteHaystack(n).includes(x))))
      .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || (isOpenExpense(b) ? 1 : 0) - (isOpenExpense(a) ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
    grid.innerHTML = '';
    if (!items.length) {
      grid.appendChild(el('div', { class: 'notes-empty' },
        all.length ? 'No notes match.' : el('div', {}, el('div', { class: 'notes-empty-title' }, 'No notes yet'),
          el('div', {}, 'Paid something and can’t enter it now? Add an “Expense to record” — it stays on Home until you do.'))));
      return;
    }
    for (const n of items) grid.appendChild(noteCard(n, today));
  }
  drawList();
}

// ── Linked notes block (property details etc.) ───────────────────────────────
export function renderLinkedNotes(container, collection, id, { reopen = null } = {}) {
  container.innerHTML = '';
  const notes = notesLinkedTo(collection, id).filter(n => !n.archived);
  const after = () => (reopen ? reopen() : renderLinkedNotes(container, collection, id));
  const add = el('button', { type: 'button', class: 'btn sm', 'data-act': 'linked-add', onclick: () => openNoteEditor({ links: [{ collection, id }] }, { onClose: after }) }, '+ Note');
  const card = el('div', { class: 'card mb-16 note-linked' },
    el('div', { class: 'card-header' }, el('div', { class: 'card-title' }, `Notes${notes.length ? ` (${notes.length})` : ''}`), add));
  if (!notes.length) card.appendChild(el('div', { class: 'muted', style: 'font-size:13px;padding:4px 0' }, 'No notes linked yet.'));
  for (const n of notes.slice(0, 10)) {
    card.appendChild(el('button', { type: 'button', class: 'note-linked-row', onclick: () => openNoteEditor(n, { onClose: after }) },
      el('span', { class: 'note-linked-title' }, (n.pinned ? '📌 ' : '') + noteTitle(n)),
      el('span', { class: 'muted' }, [isOpenExpense(n) && 'to record', n.remindOn && !n.done && `⏰ ${fmtDate(n.remindOn)}`, n.done && 'done', !n.shared && 'private'].filter(Boolean).join(' · '))));
  }
  container.appendChild(card);
}

// Local edits ('dirty') redraw the page too — the router only refreshes on
// syncs. Debounced, and held while a dialog is open (closing it redraws).
let _unsub = null, _redrawT = null;
function scheduleRedraw() {
  clearTimeout(_redrawT);
  _redrawT = setTimeout(() => {
    if (!_container) return;
    if (document.querySelector('.modal-overlay.open')) { document.addEventListener('bt:modal-closed', () => scheduleRedraw(), { once: true }); return; }
    const focused = document.activeElement?.classList?.contains('notes-search');
    const caret = focused ? document.activeElement.selectionStart : null;
    draw();
    if (focused) { const s = _container?.querySelector('.notes-search'); s?.focus(); if (caret != null) s?.setSelectionRange(caret, caret); }
  }, 250);
}

export default {
  id: 'notes',
  label: 'Notes',
  icon: '🗒️',
  render(container) {
    _container = container;
    _unsub?.();
    _unsub = subscribe(evt => { if (evt === 'dirty') scheduleRedraw(); });
    draw();
  },
  refresh() { draw(); },
  destroy() { _unsub?.(); _unsub = null; clearTimeout(_redrawT); _container = null; }
};
