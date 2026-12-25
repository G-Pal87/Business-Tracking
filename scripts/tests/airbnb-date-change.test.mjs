import { test } from 'node:test';
import assert from 'node:assert/strict';
import { _airbnbInternals as air } from '../../js/modules/payments.js';

const old = { id: 'p1', source: 'airbnb', status: 'pending', airbnbRef: 'HMTEST1',
  airbnbKey: 'HMTEST1|2027-03-01|2027-03-05', airbnbCheckIn: '2027-03-01', airbnbCheckOut: '2027-03-05' };
const moved = { confirmationCode: 'HMTEST1', airbnbKey: 'HMTEST1|2027-03-02|2027-03-06', checkIn: '2027-03-02', checkOut: '2027-03-06' };

test('a booking with changed dates is matched to its old record', () => {
  const result = air.matchPendingByRef(air.groupPendingByRef([old]), moved);
  assert.equal(result.existing?.id, 'p1');
  assert.deepEqual(result.duplicates, []);
});
