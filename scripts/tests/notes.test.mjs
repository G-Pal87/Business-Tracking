import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
const { setDb, state } = await import('../../js/core/state.js');
const data = await import('../../js/core/data.js');
const notes = await import('../../js/core/notes.js');

// Synthetic users, properties and notes only.
const load = (list = []) => {
  setDb({
    users: [{ id: 'u1', username: 'alpha', name: 'User A' }, { id: 'u2', username: 'beta', name: 'User B' }],
    properties: [{ id: 'p1', name: 'Synthetic Flat', type: 'long_term', status: 'active' }],
    vendors: [{ id: 'v1', name: 'Synthetic Plumber' }],
    notes: list
  });
  as('u1');
};
const as = id => { state.session = { userId: id, username: id === 'u1' ? 'alpha' : 'beta', name: id === 'u1' ? 'User A' : 'User B', role: 'admin' }; };
const N = (o) => ({ kind: 'note', title: '', body: '', tags: [], links: [], shared: false, ownerId: 'u1', ...o });

test('privacy: own and shared notes are visible, other people’s private ones are not', () => {
  load([N({ id: 'a', title: 'mine' }), N({ id: 'b', ownerId: 'u2', title: 'theirs, private' }), N({ id: 'c', ownerId: 'u2', shared: true, title: 'theirs, shared' }), N({ id: 'd', ownerId: '', title: 'legacy' })]);
  assert.deepEqual(notes.visibleNotes().map(n => n.id).sort(), ['a', 'c', 'd']);
  as('u2');
  assert.deepEqual(notes.visibleNotes().map(n => n.id).sort(), ['b', 'c', 'd'], 'switching user changes what is visible');
});

test('To do: open expenses always, plain notes once their reminder date has come', () => {
  const today = '2026-11-29';
  load([
    N({ id: 'e1', kind: 'expense', title: 'Plumber cash', expense: { amount: 80, currency: 'EUR', date: '2026-11-27' } }),
    N({ id: 'e2', kind: 'expense', title: 'Recorded', expenseId: 'x1', done: true }),
    N({ id: 'e3', kind: 'expense', title: 'Archived', archived: true }),
    N({ id: 'r1', title: 'Due', remindOn: '2026-11-28' }),
    N({ id: 'r2', title: 'Today', remindOn: today }),
    N({ id: 'r3', title: 'Later', remindOn: '2026-12-02' }),
    N({ id: 'r4', title: 'Done', remindOn: '2026-11-01', done: true }),
    N({ id: 'n1', title: 'No reminder' }),
    N({ id: 'x', ownerId: 'u2', kind: 'expense', title: 'Someone else private' })
  ]);
  assert.deepEqual(notes.notesToDo(today).map(n => n.id).sort(), ['e1', 'r1', 'r2']);
  assert.deepEqual(notes.upcomingReminders(today, 7).map(n => n.id), ['r3']);
  assert.equal(notes.notesBadgeCount(today), 3);
});

test('checklists: progress and toggling one item', () => {
  const body = 'Shopping\n- [ ] bulbs\n- [x] soap\n* [ ] towels\n- not a task';
  assert.deepEqual(notes.checklistProgress(body), { done: 1, total: 3 });
  const b2 = notes.toggleChecklistItem(body, 0);
  assert.match(b2, /- \[x\] bulbs/);
  assert.deepEqual(notes.checklistProgress(b2), { done: 2, total: 3 });
  assert.match(notes.toggleChecklistItem(b2, 1), /- \[ \] soap/);
  assert.equal(notes.toggleChecklistItem(body, 9), body, 'out of range: unchanged');
});

test('markdown: blocks and inline tokens, never HTML', () => {
  const bl = notes.parseMarkdown('# Title\nSome **bold** and *it* text\n\n- one\n- [x] done\n1. first\n<script>x</script> https://example.com/a.');
  assert.deepEqual(bl.map(b => b.type), ['h', 'p', 'li', 'check', 'ol', 'p']);
  assert.equal(bl[0].level, 1);
  assert.deepEqual(bl[1].inline.map(t => t.t), ['text', 'b', 'text', 'i', 'text']);
  assert.equal(bl[3].checked, true);
  const last = bl[5].inline;
  assert.equal(last[0].t, 'text');
  assert.ok(last[0].v.includes('<script>'), 'tags stay plain text');
  assert.deepEqual(last.find(t => t.t === 'link'), { t: 'link', v: 'https://example.com/a' }, 'trailing dot not part of the link');
  assert.deepEqual(notes.parseInline('snake_case_name stays'), [{ t: 'text', v: 'snake_case_name stays' }]);
});

test('expense defaults from a note: amount, date, property (field or link), vendor, description', () => {
  load();
  const d = notes.expenseDefaultsFrom(N({ kind: 'expense', title: 'Plumber cash', expense: { amount: 80, currency: 'EUR', date: '2026-11-27', vendorId: 'v1', category: 'repairs' } , links: [{ collection: 'properties', id: 'p1' }] }));
  assert.deepEqual(d, { amount: 80, currency: 'EUR', date: '2026-11-27', propertyId: 'p1', vendorId: 'v1', category: 'repairs', description: 'Plumber cash' });
  const e = notes.expenseDefaultsFrom(N({ kind: 'expense', body: 'Taxi to the flat', expense: { amount: '' } }));
  assert.equal(e.amount, undefined);
  assert.equal(e.description, 'Taxi to the flat', 'falls back to the first line');
  assert.match(e.date, /^\d{4}-\d{2}-\d{2}$/);
});

test('titles, tags and links', () => {
  load();
  assert.equal(notes.noteTitle(N({ body: '\n- [ ] call the bank\nmore' })), 'call the bank');
  assert.equal(notes.noteTitle(N({ kind: 'expense' })), 'Expense to record');
  assert.deepEqual(notes.normaliseTags(' Tax, #maintenance ,tax, Big Repairs '), ['tax', 'maintenance', 'big-repairs']);
  assert.equal(notes.linkLabel({ collection: 'properties', id: 'p1' }), 'Synthetic Flat');
  assert.equal(notes.linkLabel({ collection: 'properties', id: 'gone' }), null);
  const n = N({ id: 'l1', links: [{ collection: 'properties', id: 'p1' }], tags: ['tax'] });
  data.upsert('notes', n);
  assert.deepEqual(notes.notesLinkedTo('properties', 'p1').map(x => x.id), ['l1']);
  assert.ok(notes.noteHaystack(n).includes('synthetic flat') && notes.noteHaystack(n).includes('#tax'));
});

test('change history: private notes show as "Private note", and note text is never recorded', () => {
  load();
  data.upsert('notes', N({ id: 'h1', title: 'Secret plan', body: 'confidential' }));
  data.upsert('notes', { ...data.byId('notes', 'h1'), body: 'still confidential' });
  data.upsert('notes', N({ id: 'h2', title: 'Shared plan', shared: true }));
  const log = data.activityEntries({ collection: 'notes' });
  const h1 = log.filter(e => e.recordId === 'h1');
  assert.ok(h1.length >= 2 && h1.every(e => e.label === 'Private note'));
  const upd = h1.find(e => e.action === 'update');
  assert.ok(upd.changes.every(c => c.hidden && c.from === null && c.to === null), 'values hidden');
  assert.ok(!JSON.stringify(log).includes('confidential'));
  assert.equal(log.find(e => e.recordId === 'h2').label, 'Note · Shared plan');
});

test('Trash: someone else’s private note is not listed', () => {
  load([N({ id: 't1', title: 'mine' }), N({ id: 't2', ownerId: 'u2', title: 'theirs' }), N({ id: 't3', ownerId: 'u2', shared: true })]);
  for (const id of ['t1', 't2', 't3']) data.softDelete('notes', id);
  const ids = () => data.listDeletedRecords().filter(r => r.collection === 'notes').map(r => r.item.id).sort();
  assert.deepEqual(ids(), ['t1', 't3']);
  as('u2');
  assert.deepEqual(ids(), ['t2', 't3']);
});
