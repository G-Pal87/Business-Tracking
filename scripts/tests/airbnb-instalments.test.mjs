import test from 'node:test';
import assert from 'node:assert/strict';
import { isLaterInstalment, asInstalment, isInstalmentKey, baseKey, matchCompletedRows, combineInstalments, keyPendingRows } from '../../js/core/airbnb-instalments.js';

const row = { date: '2030-02-10', nights: 40, airbnbKey: 'CODE|2030-01-05|2030-02-14' };

test('a payment a month after the paid part of a long stay is a later instalment', () => {
  assert.equal(isLaterInstalment(row, '2030-01-06'), true);
});

test('short stays, the same payout and small date slips are not', () => {
  assert.equal(isLaterInstalment({ ...row, nights: 10 }, '2030-01-06'), false);
  assert.equal(isLaterInstalment(row, '2030-02-10'), false);
  assert.equal(isLaterInstalment(row, '2030-02-07'), false);
  assert.equal(isLaterInstalment(row, ''), false);
});

test('an instalment keeps its own key and remembers the stay it belongs to', () => {
  const later = asInstalment(row);
  assert.equal(later.airbnbKey, 'CODE|2030-01-05|2030-02-14|inst:2030-02');
  assert.equal(isInstalmentKey(later.airbnbKey), true);
  assert.equal(isInstalmentKey(row.airbnbKey), false);
  assert.equal(baseKey(later.airbnbKey), row.airbnbKey);
});

// ── Pairing export lines with stored payments ───────────────────────────────
const stay = (date, amount, type = 'Reservation', nights = 4) => ({
  date, amount, type, nights, confirmationCode: 'CODE', checkIn: '2030-01-05', checkOut: '2030-01-09',
  airbnbKey: type === 'Reservation' ? 'CODE|2030-01-05|2030-01-09' : `CODE|${type}`
});
const stored = r => ({
  source: 'airbnb', status: 'paid', propertyId: 'p1', date: r.date, amount: r.amount, airbnbType: r.type,
  airbnbNights: r.nights, confirmationCode: r.confirmationCode, airbnbKey: r.airbnbKey,
  airbnbCheckIn: r.checkIn, airbnbCheckOut: r.checkOut
});
// Imports one file of rows into `records`, as the app does, and returns the records.
function load(records, rows) {
  for (const { row, existing, duplicates } of matchCompletedRows(rows.map(r => ({ row: r, propertyId: 'p1' })), records)) {
    for (const d of duplicates) records.splice(records.indexOf(d), 1);
    if (existing) records[records.indexOf(existing)] = stored(row);
    else records.push(stored(row));
  }
  return records;
}
const amounts = records => records.map(p => p.amount).sort((a, b) => a - b);

const booked = stay('2030-01-06', 300);
const refund = stay('2030-01-20', -100, 'Resolution Adjustment');
const extra = stay('2030-01-21', 40, 'Resolution Payout');

test('a refund or extra payout that arrives later never replaces the booking', () => {
  const records = load([], [booked]);
  load(records, [refund, booked]);
  load(records, [extra]);
  assert.deepEqual(amounts(records), [-100, 40, 300]);
  load(records, [extra, refund, booked]);
  load(records, [extra, refund, booked]);
  assert.deepEqual(amounts(records), [-100, 40, 300]);
});

test('two adjustments of one booking are two records, however they arrive', () => {
  const second = stay('2030-02-02', -25, 'Resolution Adjustment');
  const records = load(load(load([], [booked]), [refund]), [second]);
  assert.deepEqual(amounts(records), [-100, -25, 300]);
  load(records, [second, refund, booked]);
  assert.deepEqual(amounts(records), [-100, -25, 300]);
});

test('two identical lines in one file both count, and only once on re-import', () => {
  const records = load(load([], [booked, refund, refund]), [booked, refund, refund]);
  assert.deepEqual(amounts(records), [-100, -100, 300]);
});

test('a corrected amount updates the same record', () => {
  const records = load(load([], [booked]), [{ ...booked, amount: 310 }]);
  assert.deepEqual(amounts(records), [310]);
});

const part = (date, amount) => ({ ...stay(date, amount, 'Reservation', 40), checkOut: '2030-02-14', airbnbKey: 'CODE|2030-01-05|2030-02-14' });

test('monthly instalments stay separate in any order, and add up to one stay', () => {
  const jan = part('2030-01-06', 1000), feb = part('2030-02-06', 300);
  for (const files of [[[jan], [feb]], [[feb], [jan]], [[feb, jan], [feb, jan]], [[jan], [feb, jan], [feb]]]) {
    const records = files.reduce(load, []);
    assert.deepEqual(amounts(records), [300, 1000]);
    const [whole, ...rest] = combineInstalments(records);
    assert.equal(rest.length, 0);
    assert.equal(whole.amount, 1300);
    assert.equal(whole.date, '2030-01-06');
  }
});

test('an older combined record is split again by re-importing both lines', () => {
  const records = [stored(part('2030-02-06', 1300))];
  load(records, [part('2030-02-06', 300), part('2030-01-06', 1000)]);
  assert.deepEqual(amounts(records), [300, 1000]);
});

test('refunds are not merged into the stay', () => {
  const records = [stored(booked), stored(refund)];
  assert.deepEqual(combineInstalments(records), records);
});

// ── Upcoming payouts ─────────────────────────────────────────────────────────
const up = (date, amount, nights = 70) => ({
  date, amount, type: 'Reservation', nights, confirmationCode: 'L', checkIn: '2030-01-05', checkOut: '2030-03-16',
  airbnbKey: 'L|2030-01-05|2030-03-16'
});
const waiting = (r, key = r.airbnbKey) => ({ source: 'airbnb', status: 'pending', date: r.date, amount: r.amount, airbnbNights: r.nights, airbnbKey: key });
const keys = (rows, records, paidDate = null) => keyPendingRows(rows.map(row => ({ row, paidDate })), records).map(r => r.airbnbKey);

test('two unpaid instalments of a long stay each get their own key', () => {
  const base = up('2030-02-02', 1500).airbnbKey;
  assert.deepEqual(keys([up('2030-02-02', 1500), up('2030-03-04', 1400)], []), [base, `${base}|inst:2030-03`]);
  // row order in the file does not matter, and importing again changes nothing
  const stored = [waiting(up('2030-02-02', 1500)), waiting(up('2030-03-04', 1400), `${base}|inst:2030-03`)];
  assert.deepEqual(keys([up('2030-03-04', 1400), up('2030-02-02', 1500)], stored), [`${base}|inst:2030-03`, base]);
  // only the second is listed while the first still waits: it must not overwrite it
  assert.deepEqual(keys([up('2030-03-04', 1400)], [waiting(up('2030-02-02', 1500))]), [`${base}|inst:2030-03`]);
});

test('a short stay keeps its one key, and a slipped date is the same payout', () => {
  const short = up('2030-02-02', 300, 5);
  assert.deepEqual(keys([short], [waiting(up('2030-01-06', 300, 5))]), [short.airbnbKey]);
  assert.deepEqual(keys([up('2030-02-09', 1500)], [waiting(up('2030-02-02', 1500))]), [short.airbnbKey]);
});
