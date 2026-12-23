import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAirbnbList, rowStatus } from '../../js/core/airbnb-list.js';
import { strategySettings, resolveStrategy, adjustFor, upliftNote } from '../../js/core/pricing-strategy.js';
import { propertyFeeSettings } from '../../js/core/airbnb-fees.js';
import { finishedNights } from '../../js/core/pricing-model.js';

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

test('fixed prices override every strategy choice', () => {
  const ss = strategySettings({ fixedPrices: true, pricingStrategy: 'auto' });
  const prop = { pricingStrategy: 'maximise', monthStrategies: { '2027-01': { strategy: 'fill' } } };
  assert.equal(ss.strategy, 'balanced');
  assert.equal(resolveStrategy(ss, prop, '2027-01').strategy, 'balanced');
  assert.equal(resolveStrategy(strategySettings({}), prop, '2027-01').strategy, 'fill');
});

test('fixed prices learn from finished months only', () => {
  const nights = new Map([['2025-12-01', { learnW: 1 }], ['2026-12-28', { learnW: 1 }]]);
  assert.deepEqual([...finishedNights(nights, '2026-12').keys()], ['2025-12-01']);
  assert.equal(finishedNights(nights, '2025-12').size, 2);
});

test('a property can have its own weekend uplift, including none', () => {
  const af = { weekendUpliftPct: 10 };
  assert.equal(propertyFeeSettings(af, {}).weekendUpliftPct, 10);
  assert.equal(propertyFeeSettings(af, { weekendUpliftPct: 25 }).weekendUpliftPct, 25);
  assert.equal(propertyFeeSettings(af, { weekendUpliftPct: 0 }).weekendUpliftPct, 0);
});

test('your % change: a month replaces the all-months figure, 0 included', () => {
  const prop = { priceAdjustPct: 10, monthAdjustPct: { '2027-01': 0, '2027-08': 25 } };
  assert.deepEqual(adjustFor(prop, '2027-02'), { pct: 10, source: 'all' });
  assert.deepEqual(adjustFor(prop, '2027-08'), { pct: 25, source: 'month' });
  assert.equal(adjustFor(prop, '2027-01').pct, 0);
  assert.equal(adjustFor({}, '2027-01').pct, 0);
});

test('the row note shows growth, your change and the combined figure', () => {
  assert.equal(upliftNote(8, 0), 'includes +8% growth');
  assert.equal(upliftNote(0, 0), 'no growth');
  assert.equal(upliftNote(0, -5), 'your change −5%, no growth');
  assert.equal(upliftNote(8, 10), '+8% growth, +10% yours = +19%');
});
