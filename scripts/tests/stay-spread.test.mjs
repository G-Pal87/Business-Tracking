import test from 'node:test';
import assert from 'node:assert/strict';
import { spreadOverStay } from '../../js/core/stay-spread.js';

// Made-up 35-night stay paid in two instalments, with a refund.
const stay = { airbnbCheckIn: '2030-07-22', airbnbCheckOut: '2030-08-26' };
const records = [
  { ...stay, id: 'a', date: '2030-07-23', amount: 3000, airbnbNights: 35, airbnbCleaningFee: 70 },
  { ...stay, id: 'b', date: '2030-08-23', amount: 500, airbnbNights: 35 },
  { ...stay, id: 'c', date: '2030-09-02', amount: -350 }
];
const total = rows => Math.round(rows.reduce((s, r) => s + r.amount, 0) * 100) / 100;
const month = (rows, m) => total(rows.filter(r => r.date.startsWith(m)));

test('money follows the nights: 10 in July, 25 in August', () => {
  const rows = spreadOverStay(records, '2030-01-01', '2030-12-31');
  assert.equal(month(rows, '2030-07'), 900);
  assert.equal(month(rows, '2030-08'), 2250);
  assert.equal(month(rows, '2030-09'), 0);
  assert.equal(total(rows), 3150);
});

test('neighbouring periods add back to the cent, and keep the payout date', () => {
  const odd = [{ ...stay, id: 'x', date: '2030-07-23', amount: 100.01 }];
  const parts = [['2030-07-01', '2030-07-31'], ['2030-08-01', '2030-08-09'], ['2030-08-10', '2030-08-31']]
    .flatMap(([s, e]) => spreadOverStay(odd, s, e));
  assert.equal(total(parts), 100.01);
  assert.deepEqual(parts.map(r => r.paidDate), ['2030-07-23', '2030-07-23', '2030-07-23']);
});

test('nights and cleaning fee are shared too', () => {
  const [july] = spreadOverStay([records[0]], '2030-07-01', '2030-07-31');
  assert.equal(july.airbnbNights, 10);
  assert.equal(july.airbnbCleaningFee, 20);
});

test('a payment without stay dates stays whole on its payout date', () => {
  const loose = { id: 'z', date: '2030-03-05', amount: 40 };
  assert.deepEqual(spreadOverStay([loose], '2030-03-01', '2030-03-31'), [loose]);
  assert.deepEqual(spreadOverStay([loose], '2030-04-01', '2030-04-30'), []);
});

test('a stay over new year is split between the years', () => {
  const rows = spreadOverStay([{ id: 'n', date: '2030-12-31', amount: 400, checkIn: '2030-12-30', checkOut: '2031-01-03' }], '2031-01-01', '2031-12-31');
  assert.equal(total(rows), 200);
});
