import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
const m = await import('../../js/core/pricing-model.js');
const near = (a, b, eps = 0.01) => assert.ok(Math.abs(a - b) < eps, `${a} \u2249 ${b}`);
// Synthetic nights: n of them in a month at one rate.
const nights = (ym, n, base, w = 1) => Array.from({ length: n }, (_, i) => ({ date: `${ym}-${String(i + 1).padStart(2, '0')}`, base, adrBase: base, w }));
const pool = (yearsAgo, n, base) => ({ yearsAgo, entries: nights(`${2027 - yearsAgo}-08`, n, base) });
const rateOf = chosen => chosen.reduce((s, p) => s + p.rate * p.n * p.weight, 0) / chosen.reduce((s, p) => s + p.n * p.weight, 0);

test('growth is the median same-month change, kept within 0 to 8%', () => {
  const data = (a, b, c) => [
    ...nights('2025-03', 10, 100), ...nights('2025-04', 10, 100), ...nights('2025-05', 10, 100),
    ...nights('2026-03', 10, a), ...nights('2026-04', 10, b), ...nights('2026-05', 10, c)];
  near(m.measureGrowth(data(104, 105, 130), '2026-12-23').pct, 5);
  near(m.measureGrowth(data(120, 130, 140), '2026-12-23').pct, 8);
  near(m.measureGrowth(data(80, 90, 95), '2026-12-23').pct, 0);
  assert.equal(m.measureGrowth(nights('2026-03', 10, 100), '2026-12-23').pct, 0);
});

test('own % beats a non-zero global one, which beats the measured one', () => {
  assert.equal(m.growthFor({ growthPct: 0 }, 5, [], '2026-12-23').pct, 0);
  assert.equal(m.growthFor({}, 5, [], '2026-12-23').pct, 5);
  assert.equal(m.growthFor({ growthPct: null }, 0, [], '2026-12-23').source, 'measured');
});

test('a full last year is used alone and grown; older years are ignored', () => {
  const c = m.selectPools([pool(1, 20, 120), pool(2, 20, 80)], 5);
  assert.equal(c.length, 1);
  near(rateOf(c), 126);
});

test('a thin last year is filled in from the year before, each grown to the target year', () => {
  const c = m.selectPools([pool(1, 5, 120), pool(2, 10, 90)], 10);
  near(rateOf(c), (5 * 132 + 10 * 108.9) / 15);
});

test('nights booked in the target month take over', () => {
  near(rateOf(m.selectPools([pool(0, 15, 150), pool(1, 20, 100)], 5)), 150);
  near(rateOf(m.selectPools([pool(0, 4, 150), pool(1, 20, 100)], 0)), (4 * 150 + 11 * 100) / 15);
});

test('money taken back is netted off the booking, fee included', () => {
  const net = m.netOfDeductions({ amount: 964, airbnbGrossEarnings: 1000, airbnbServiceFee: 36, airbnbCleaningFee: 60 },
    [{ amount: -482, airbnbGrossEarnings: -500, airbnbServiceFee: 18 }]);
  assert.equal(net.amount, 482); assert.equal(net.airbnbGrossEarnings, 500);
  assert.equal(net.airbnbServiceFee, 18); assert.equal(net.airbnbCleaningFee, 60);
});
