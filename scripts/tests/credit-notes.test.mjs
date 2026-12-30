import { test } from 'node:test';
import assert from 'node:assert/strict';
import { creditTotals, creditedTotal, isFullyCredited, nextCreditNumber, followOriginal, printable, creditStatusLabel, restoreBlocker, isSettledByCredit } from '../../js/core/credit-notes.js';
import { state } from '../../js/core/state.js';
import { upsert, restoreRecord, restoreRecords, softDelete } from '../../js/core/data.js';

const original = { id: 'i1', number: '1', issueDate: '2027-01-05', dueDate: '2027-02-04', status: 'sent',
  subtotal: 1000, taxRate: 19, tax: 190, total: 1190 };
const line = { description: 'Made-up consulting', quantity: 4, unit: 'day', rate: 250 };
const note = extra => ({ id: 'c1', docType: 'credit_note', creditOfId: 'i1', creditMode: 'offset', number: 'CN-1',
  issueDate: '2027-01-10', status: 'sent', ...creditTotals([line], original), ...extra });

test('a full credit is the exact negative of the invoice', () => {
  const t = creditTotals([line], original);
  assert.deepEqual([t.subtotal, t.tax, t.total, t.lineItems[0].quantity], [-1000, -190, -1190, -4]);
  assert.equal(isFullyCredited([original, note()], original), true);
  assert.equal(isFullyCredited([original, note({ status: 'draft' })], original), false);
});

test('a partial credit takes tax at the invoice rate', () => {
  const t = creditTotals([{ ...line, quantity: 1 }], original);
  assert.deepEqual([t.subtotal, t.tax, t.total], [-250, -47.5, -297.5]);
  assert.equal(creditedTotal([note(t)], 'i1'), 297.5);
});

test('numbers run CN-1, CN-2 and restart each year', () => {
  assert.equal(nextCreditNumber([note()], '2027'), 'CN-2');
  assert.equal(nextCreditNumber([note()], '2028'), 'CN-1');
});

test('a note against an unpaid invoice is applied when the invoice is paid', () => {
  state.db = { invoices: [{ ...original }, note({ dueDate: original.dueDate })] };
  state._ix = null;
  upsert('invoices', { ...original, status: 'paid', paidDate: '2027-02-01' });
  const applied = state.db.invoices.find(i => i.id === 'c1');
  assert.deepEqual([applied.status, applied.paidDate], ['paid', '2027-02-01']);
  assert.equal(creditStatusLabel(applied), 'Applied');
});

test('a refund note is left as entered and prints negative amounts', () => {
  const refund = note({ creditMode: 'refund' });
  assert.equal(followOriginal(refund, { ...original, status: 'paid' }), refund);
  assert.equal(creditStatusLabel(refund), 'Refund due');
  const p = printable(refund);
  assert.deepEqual([p.total, p.tax, p.lineItems[0].total, p.lineItems[0].quantity], [-1190, -190, -1000, 4]);
});

test('a deleted note only comes back when it still fits its invoice', () => {
  const gone = note({ deletedAt: 1 });
  assert.match(restoreBlocker([{ ...original, deletedAt: 1 }, gone], gone), /first/);
  assert.match(restoreBlocker([original, gone, note({ id: 'c2' })], gone), /more than/);
  assert.equal(restoreBlocker([original, gone], gone), null);
});

test('a note restored after its invoice was paid is applied', () => {
  state.db = { invoices: [{ ...original }, note({ dueDate: original.dueDate })] };
  state._ix = null;
  softDelete('invoices', 'c1');
  upsert('invoices', { ...original, status: 'paid', paidDate: '2027-02-01' });
  assert.equal(restoreRecord('invoices', 'c1'), true);
  assert.equal(state.db.invoices.find(i => i.id === 'c1').status, 'paid');
});

test('nothing is owed on an unpaid invoice credited in full', () => {
  const all = [original, note()];
  assert.equal(isSettledByCredit(all, original), true);
  assert.equal(isSettledByCredit(all, all[1]), true);
  assert.equal(isSettledByCredit([original], original), false);
});

test('restoring together brings the invoice back before its note', () => {
  state.db = { invoices: [{ ...original, deletedAt: 1 }, note({ deletedAt: 1 })] };
  state._ix = null;
  assert.equal(restoreRecords([{ collection: 'invoices', id: 'c1' }, { collection: 'invoices', id: 'i1' }]), 2);
});

test('a note follows an invoice marked overdue by hand', () => {
  assert.equal(followOriginal(note(), { ...original, status: 'overdue' }).status, 'overdue');
});
