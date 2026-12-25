// Run with: node --test scripts/tests/*.test.mjs
// Synthetic records only; never real data.
import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
document.documentElement = {};

const { state, setDb } = await import('../../js/core/state.js');
const data = await import('../../js/core/data.js');
const { planCompletedImport } = await import('../../js/modules/payments.js');
const { buildRestoredDb } = await import('../../js/modules/settings.js');
const { removalWarning } = await import('../../js/modules/users.js');
const { redactForDebug } = await import('../../js/core/redact.js');
const { toEUR, getFxWarnings, byId, softDelete, deletePayment, restoreRecord, restoreRecords, previewRuleApplication } = data;

const load = db => { setDb(db); state.session = { username: 'tester', role: 'admin', userId: 'u1' }; };

test('HUF with no rate at all still counts as 0, and says so once', () => {
  load({ settings: { fxRates: { yearRates: {} } } });
  assert.equal(toEUR(1000, 'HUF', '2030-01-01'), 0);
  assert.equal(toEUR(2000, 'HUF', '2031-01-01'), 0);
  assert.equal(getFxWarnings().filter(w => /counted as 0/.test(w)).length, 1);
});

// ── Airbnb: a paid booking whose dates change ────────────────────────────────
const findProp = () => ({ id: 'p1' });
const paid = extra => ({
  id: 'pay1', source: 'airbnb', status: 'paid', propertyId: 'p1', date: '2030-01-06', amount: 300,
  airbnbType: 'Reservation', airbnbNights: 4, confirmationCode: 'CODE', airbnbCheckIn: '2030-01-05',
  airbnbCheckOut: '2030-01-09', airbnbKey: 'CODE|2030-01-05|2030-01-09', ...extra
});
const line = (date, checkIn, checkOut, extra) => ({
  date, checkIn, checkOut, amount: 300, type: 'Reservation', nights: 4, confirmationCode: 'CODE',
  airbnbKey: `CODE|${checkIn}|${checkOut}`, listing: 'L', ...extra
});
const other = line('2030-01-02', '2030-01-01', '2030-01-02', { confirmationCode: 'OTHER', airbnbKey: 'OTHER|a|b' });

for (const [name, row] of [
  ['overlapping', line('2030-01-07', '2030-01-06', '2030-01-10')],
  ['completely new', line('2030-01-20', '2030-01-19', '2030-01-23')]
]) {
  test(`changed dates (${name}) update the same record instead of removing it`, () => {
    // The second row only widens the period the file covers.
    const { pairs, orphans } = planCompletedImport([other, row, { ...other, date: '2030-01-30' }], [paid()], findProp);
    assert.equal(pairs[1].existing?.id, 'pay1');
    assert.deepEqual(orphans, []);
  });
}

test('a booking that really disappeared is still removed', () => {
  const { orphans } = planCompletedImport([other, { ...other, date: '2030-01-30' }], [paid()], findProp);
  assert.deepEqual(orphans.map(p => p.id), ['pay1']);
});

// ── Trash restore puts links back ────────────────────────────────────────────
const electricityDb = () => ({
  expenses: [{ id: 'e1', amount: 5000, currency: 'HUF', date: '2030-02-01', category: 'electricity', electricityCycleId: 'c1' }],
  electricityCycles: [{ id: 'c1', propertyId: 'p1', period: '2030-01', expenseId: 'e1', paidAt: '2030-02-01', invoiceAmount: 5000, invoiceCurrency: 'HUF', invoiceNo: 'INV-1' }]
});

test('restoring an electricity expense marks its bill paid again', () => {
  load(electricityDb());
  softDelete('expenses', 'e1');
  assert.equal(byId('electricityCycles', 'c1').paidAt, undefined);
  restoreRecord('expenses', 'e1');
  const c = byId('electricityCycles', 'c1');
  assert.equal(c.expenseId, 'e1');
  assert.equal(c.paidAt, '2030-02-01');
  assert.equal(c.invoiceNo, 'INV-1');
});

const vendorDb = () => ({
  payments: [{ id: 'pay1', amount: 500, status: 'paid', propertyId: 'p1', linkedExpenseId: 'e1', collectedByVendorId: 'v1', collectionMethod: 'vendor_cash' }],
  expenses: [{ id: 'e1', amount: 500, vendorId: 'v1', linkedPaymentId: 'pay1', paidVia: 'rent_collected_by_vendor' }]
});

test('restoring rent a vendor collected brings its expense back', () => {
  load(vendorDb());
  softDelete('payments', 'pay1');
  assert.ok(byId('expenses', 'e1').deletedAt);
  restoreRecord('payments', 'pay1');
  assert.ok(!byId('expenses', 'e1').deletedAt);
  assert.equal(byId('payments', 'pay1').linkedExpenseId, 'e1');
});

test('restoring the vendor expense links the payment again', () => {
  load(vendorDb());
  softDelete('expenses', 'e1');
  assert.equal(byId('payments', 'pay1').linkedExpenseId, undefined);
  restoreRecords([{ collection: 'expenses', id: 'e1' }]);
  assert.equal(byId('payments', 'pay1').linkedExpenseId, 'e1');
  assert.equal(byId('payments', 'pay1').collectedByVendorId, 'v1');
});

test('restoring a booking brings back its generated expenses and uses the stock again', () => {
  load({
    payments: [{ id: 'pay1', confirmationCode: 'CODE', propertyId: 'p1' }],
    expenses: [{ id: 'e1', isGenerated: true, reservationRuleId: 'r1', reservationRef: 'CODE', inventoryItemId: 'i1', inventoryQty: 2, inventoryBatches: [{ batchId: 'b1', qty: 2 }] }],
    inventory: [{ id: 'i1', batches: [{ id: 'b1', qty: 10, remaining: 8 }] }]
  });
  deletePayment('pay1');
  assert.equal(byId('inventory', 'i1').batches[0].remaining, 10);
  restoreRecord('payments', 'pay1');
  assert.ok(!byId('expenses', 'e1').deletedAt);
  assert.equal(byId('inventory', 'i1').batches[0].remaining, 8);
});

// ── Reservation rules: count before applying ─────────────────────────────────
test('previewing a rule counts the expenses it would add and writes nothing', () => {
  const rule = { id: 'r1', enabled: true, amountSource: 'fixed', fixedAmount: 20, category: 'cleaning' };
  const pay = (id, code) => ({ id, confirmationCode: code, propertyId: 'p1', stream: 'short_term_rental', date: '2030-01-01' });
  load({ reservationExpenseRules: [rule], payments: [pay('a', 'A'), pay('b', 'B')], expenses: [] });
  assert.deepEqual(previewRuleApplication(rule), { added: 2, changed: 0 });
  assert.equal(state.db.expenses.length, 0);
  data.reapplyRuleToAllPayments(rule);
  assert.deepEqual(previewRuleApplication(rule), { added: 0, changed: 0 });
  assert.deepEqual(previewRuleApplication({ ...rule, fixedAmount: 30 }), { added: 0, changed: 2 });
});

// ── Restoring a backup ───────────────────────────────────────────────────────
test('a restored backup keeps the current users unless asked', () => {
  load({ users: [{ id: 'u1', username: 'now', updatedAt: 5 }] });
  const backup = { users: [{ id: 'u1', username: 'old' }, { id: 'u2', username: 'removed' }], payments: [{ id: 'x' }] };
  const kept = buildRestoredDb(backup);
  assert.deepEqual(kept.users.map(u => [u.id, u.username, u.updatedAt]), [['u1', 'now', 5]]);
  const restored = buildRestoredDb(backup, { restoreUsers: true });
  assert.deepEqual(restored.users.map(u => u.username), ['old', 'removed']);
});

test('removing a user warns that their access remains', () => {
  assert.match(removalWarning('sam'), /does NOT remove their access/);
  assert.match(removalWarning('sam'), /GitHub token/);
  assert.match(removalWarning('sam'), /encryption key/);
});

test('debug export redacts labels, vendor fields, history and conflict copies', () => {
  const out = redactForDebug({
    expenses: [{ id: 'e1', vendor: 'Secret Vendor', createdBy: 'secretuser', amount: 4 }],
    payments: [{ id: 'p1', label: 'Secret Label' }],
    notes: [{ id: 'n1', title: 'Secret Title', body: 'Secret Body', tags: ['SecretTag'] }],
    activityLog: [{ id: 'a1', by: 'Secret Person', label: 'Payment · Secret Guest', changes: [
      { field: 'vendor', from: 'Secret Old', to: 'Secret New' }, { field: 'amount', from: 1, to: 2 },
      { field: 'documents', from: null, to: '[{"name":"Secret File"}]' }, { field: 'status', from: 'pending', to: 'paid' }] }],
    syncConflicts: [{ id: 'c1', collection: 'tenants', lostVersion: { id: 't1', name: 'Secret Tenant' } }]
  });
  assert.ok(!/secret/i.test(JSON.stringify(out)), JSON.stringify(out));
  assert.deepEqual(out.activityLog[0].changes[3], { field: 'status', from: 'pending', to: 'paid' });
  assert.equal(out.activityLog[0].changes[1].to, 2);
});
