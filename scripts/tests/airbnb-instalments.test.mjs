import test from 'node:test';
import assert from 'node:assert/strict';
import { isLaterInstalment, asInstalment, isInstalmentKey, baseKey } from '../../js/core/airbnb-instalments.js';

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
