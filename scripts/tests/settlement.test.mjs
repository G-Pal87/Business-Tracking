import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
const { setDb } = await import('../../js/core/state.js');
const data = await import('../../js/core/data.js');
const { computeSettlement, applyTermination } = await import('../../js/core/settlement.js');

// Synthetic lease: 1 000 a month, calendar months, deposit 1 000.
const load = ({ paidSep = true, paidAug = true, moveIn = false, deposit = 1000 } = {}) => setDb({
  settings: {},
  properties: [{ id: 'p1', name: 'Flat', type: 'long_term', currency: 'EUR', owner: 'you' }],
  tenants: [{ id: 't1', propertyId: 'p1', name: 'Anna Kiss', leaseStartDate: moveIn ? '2026-01-17' : '2026-01-01', leaseEndDate: '2027-12-31',
    monthlyRent: 1000, currency: 'EUR', deposit, status: 'active', paymentDayOfMonth: moveIn ? 17 : 1, ...(moveIn ? { rentFromMoveIn: true } : {}) }],
  payments: [
    ...Array.from({ length: 7 }, (_, i) => ({ id: `r${i + 1}`, propertyId: 'p1', tenantId: 't1', amount: 1000, currency: 'EUR', date: `2026-0${i + 1}-01`, status: 'paid', type: 'rental', stream: 'long_term_rental' })),
    ...(paidAug ? [{ id: 'r8', propertyId: 'p1', tenantId: 't1', amount: 1000, currency: 'EUR', date: '2026-08-01', status: 'paid', type: 'rental', stream: 'long_term_rental' }] : []),
    ...(paidSep ? [{ id: 'r9', propertyId: 'p1', tenantId: 't1', amount: 1000, currency: 'EUR', date: '2026-09-01', status: 'paid', type: 'rental', stream: 'long_term_rental' }] : [])
  ]
});
const tenant = () => data.byId('tenants', 't1');

const sched = mk => data.generatePaymentSchedule(data.byId('properties', 'p1')).filter(e => e.monthKey === mk);
const rec = mk => data.buildReconciliationData(2026, '', 'all')[0].months[Number(mk.slice(5)) - 1];
const settle = opts => { const s = computeSettlement({ tenant: tenant(), ...opts }); applyTermination(tenant(), s, { note: opts.note }); return s; };
const pay = (id, mk, amount) => data.upsert('payments', { id, propertyId: 'p1', tenantId: 't1', amount, currency: 'EUR', date: `${mk}-01`, rentMonth: mk, status: 'paid', type: 'rental', stream: 'long_term_rental' });

test('suggested: days to the termination date, or to the day before a new tenant pays', () => {
  load();
  const s = computeSettlement({ tenant: tenant(), termDate: '2026-09-12' });
  assert.deepEqual([s.period.from, s.period.to, s.period.paid, s.period.due, s.refund, s.toGiveBack], ['2026-09-01', '2026-09-30', 1000, 400, 600, 1600]);
  const r = computeSettlement({ tenant: tenant(), termDate: '2026-09-12', replacementFrom: '2026-09-21' });
  assert.deepEqual([r.period.due, r.refund, r.changed], [666.67, 333.33, false]);
  // a new tenant only after the period → the whole period is charged
  assert.equal(computeSettlement({ tenant: tenant(), termDate: '2026-09-12', replacementFrom: '2026-10-05' }).refund, 0);
});

test('the confirmed figure is what the schedule and Reconciliation show', () => {
  load();
  const s = settle({ termDate: '2026-09-12', edits: { '2026-09': 750 }, note: 'agreed' });
  assert.deepEqual([s.refund, s.changed], [250, true]);
  const [sep] = sched('2026-09');
  assert.deepEqual([sep.amount, sep.paid], [750, true]);
  assert.deepEqual([rec('2026-09').expected, rec('2026-09').actual], [750, 750]);
  assert.equal(sched('2026-10').length, 0);
});

test('a part payment: only the excess is refunded, a shortfall is owed', () => {
  load({ paidSep: false });
  pay('part', '2026-09', 400);
  assert.deepEqual((s => [s.refund, s.rentRows.length])(computeSettlement({ tenant: tenant(), termDate: '2026-09-12' })), [0, 0]);
  const s = computeSettlement({ tenant: tenant(), termDate: '2026-09-18' });
  assert.deepEqual([s.refund, s.rentRows[0].amount, s.toGiveBack], [0, 200, 800]);
});

test('deposit too small: the rest stays owed, and Mark Paid takes only that', () => {
  load({ paidSep: false, deposit: 500 });
  const s = settle({ termDate: '2026-09-30' });
  assert.equal(s.tenantOwes, 500);
  const [sep] = sched('2026-09');
  assert.deepEqual([sep.amount, sep.paid, sep.overdue, sep.outstanding], [1000, false, true, 500]);
  pay('rest', '2026-09', 500);
  assert.equal(sched('2026-09')[0].paid, true);
});

test('unpaid rent left off the deposit stays owed; earlier months can be changed', () => {
  load({ paidAug: false, paidSep: false });
  const s = settle({ termDate: '2026-09-15', includeUnpaidRent: false });
  assert.deepEqual([s.toGiveBack, s.stillOwedRent], [1000, 1500]);
  assert.equal(sched('2026-08')[0].outstanding, 1000);
  assert.equal(sched('2026-09')[0].outstanding, 500);
  load({ paidAug: false });
  settle({ termDate: '2026-09-12', edits: { '2026-08': 0 }, note: 'waived' });
  assert.deepEqual([sched('2026-08')[0].amount, sched('2026-08')[0].paid], [0, true]);
});

test('rent paid ahead is refunded', () => {
  load();
  pay('oct', '2026-10', 1000);
  const s = settle({ termDate: '2026-09-30' });
  assert.deepEqual([s.totalRefund, s.toGiveBack], [1000, 2000]);
  assert.equal(rec('2026-10').actual, 0);
});

test('changing a settlement replaces its records', () => {
  load({ paidAug: false });
  settle({ termDate: '2026-09-12', deductions: [{ reason: 'Cleaning', amount: 100 }] });
  const first = tenant().terminationSettlement.paymentIds;
  settle({ termDate: '2026-09-12', edits: { '2026-09': 500 }, note: 'fix', excludeIds: first });
  assert.ok(first.every(id => !data.listActivePayments().some(p => p.id === id)));
  assert.equal(rec('2026-09').actual, 500);
  assert.equal(rec('2026-08').actual, 1000);
  assert.equal(data.listActivePayments().filter(p => p.type === 'deposit_withheld').length, 0);
});

test('pro-rating off suggests the whole period; moving the date drops the confirmed figure', () => {
  load();
  data.upsert('tenants', { ...tenant(), prorateRent: false });
  assert.equal(computeSettlement({ tenant: tenant(), termDate: '2026-09-12' }).period.due, 1000);
  load();
  settle({ termDate: '2026-09-12', edits: { '2026-09': 750 }, note: 'x' });
  data.upsert('tenants', { ...tenant(), terminationDate: '2026-09-15', leaseEndDate: '2026-09-15' });
  assert.equal(sched('2026-09')[0].amount, 500);
});

test('rent from move-in day: the period runs 17th → 16th', () => {
  load({ moveIn: true, paidSep: false });
  pay('r10', '2026-09', 1000);
  const s = computeSettlement({ tenant: tenant(), termDate: '2026-10-01' });
  assert.deepEqual([s.period.from, s.period.to, s.period.chargedDays, s.refund], ['2026-09-17', '2026-10-16', 15, 500]);
});

test('an untagged payment that may be someone else\'s is never refunded', () => {
  load();
  data.upsert('payments', { id: 'oct', propertyId: 'p1', amount: 1100, currency: 'EUR', date: '2026-10-01', status: 'paid', type: 'rental', stream: 'long_term_rental' });
  const s = computeSettlement({ tenant: tenant(), termDate: '2026-09-30' });
  assert.deepEqual([s.aheadRows.length, s.toGiveBack, s.untagged.map(u => u.id)], [0, 1000, ['oct']]);
});

test('an untagged payment for the leaver\'s own month still counts, unless another lease covers it', () => {
  load({ paidSep: false });
  data.upsert('payments', { id: 'sep', propertyId: 'p1', amount: 1000, currency: 'EUR', date: '2026-09-01', status: 'paid', type: 'rental', stream: 'long_term_rental' });
  assert.equal(computeSettlement({ tenant: tenant(), termDate: '2026-09-30' }).period.paid, 1000);
  data.upsert('tenants', { id: 't2', propertyId: 'p1', name: 'Next', leaseStartDate: '2026-09-16', monthlyRent: 1100, currency: 'EUR', status: 'active' });
  const s = computeSettlement({ tenant: tenant(), termDate: '2026-09-15' });
  assert.deepEqual([s.period.paid, s.untagged.map(u => u.id)], [0, ['sep']]);
});

test('payments in another currency are converted to the lease currency', () => {
  setDb({
    settings: { fxRates: { yearRates: { 2026: 0.0025 } } },
    properties: [{ id: 'p1', name: 'Flat', type: 'long_term', currency: 'HUF', owner: 'you' }],
    tenants: [{ id: 't1', propertyId: 'p1', name: 'A', leaseStartDate: '2026-09-01', leaseEndDate: '2027-12-31', monthlyRent: 400000, currency: 'HUF', deposit: 0, status: 'active', paymentDayOfMonth: 1 }],
    payments: [{ id: 'e', propertyId: 'p1', tenantId: 't1', amount: 1000, currency: 'EUR', date: '2026-09-01', status: 'paid', type: 'rental', stream: 'long_term_rental' }]
  });
  const s = computeSettlement({ tenant: tenant(), termDate: '2026-09-15', includeUnpaidRent: true, edits: {} });
  assert.deepEqual([s.period.paid, s.period.due, s.refund], [400000, 200000, 200000]);
  // a small exchange-rate gap on a full month is not suggested as owed
  data.upsert('payments', { ...data.byId('payments', 'e'), amount: 995 });
  const full = settle({ termDate: '2026-09-30' });
  assert.equal(full.tenantOwes, 0);
  assert.equal(sched('2026-09')[0].paid, true);
});
