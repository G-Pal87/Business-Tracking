import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAirbnbList, rowStatus } from '../../js/core/airbnb-list.js';

const isWe = d => [5, 6].includes(new Date(`${d}T00:00:00Z`).getUTCDay());
const priceOf = date => {
  const xmas = date.slice(5) >= '12-24' && date.slice(5) <= '12-26';
  return { price: (xmas ? 90 : 60) * (isWe(date) ? 1.1 : 1), weekend: isWe(date), special: xmas ? 'Christmas' : null };
};

test('one row per month for 12 months, plus special-date periods', () => {
  const rows = buildAirbnbList(priceOf, '2026-12-23');
  assert.equal(rows.filter(r => r.type === 'month').length, 12);
  assert.deepEqual([rows[0].key, rows[0].from, rows[0].wd, rows[0].we], ['2026-12', '2026-12-23', 60, null]);   // its only Fri/Sat left are Christmas
  const x = rows.find(r => r.type === 'special');
  assert.deepEqual([x.key, x.from, x.to, x.wd, x.we], ['Christmas:2026', '2026-12-24', '2026-12-26', 90, 99]);
});

test('a special period keeps its key while its first days pass', () => {
  const x = buildAirbnbList(priceOf, '2026-12-25').find(r => r.type === 'special');
  assert.equal(x.key, 'Christmas:2026');
  assert.equal(x.from, '2026-12-25');
});

test('a month with nothing to price has no prices', () => {
  const rows = buildAirbnbList(() => null, '2026-12-23', 1);
  assert.equal(rowStatus(rows[0], null), 'none');
});

test('status follows what was entered', () => {
  const row = { wd: 60, we: 66 };
  assert.equal(rowStatus(row, undefined), 'todo');
  assert.equal(rowStatus(row, { wd: 60, we: 66 }), 'entered');
  assert.equal(rowStatus(row, { wd: 61, we: 66 }), 'entered');
  assert.equal(rowStatus(row, { wd: 55, we: 66 }), 'changed');
  assert.equal(rowStatus({ wd: 60, we: null }, { wd: 60, we: 66 }), 'entered');
});
