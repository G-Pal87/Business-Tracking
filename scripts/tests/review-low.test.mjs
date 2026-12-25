// Low-severity review fixes. Synthetic inline data only.
// Run: node --test scripts/tests/*.test.mjs
import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.getComputedStyle = globalThis.getComputedStyle || (() => ({ getPropertyValue: () => '' }));
document.documentElement = document.documentElement || { style: {} };

const { setDb } = await import('../../js/core/state.js');
const { todayYmd, addDaysYmd } = await import('../../js/core/dates.js');
const { moneyData } = await import('../../js/modules/home.js');
const { getActualsForYear } = await import('../../js/modules/cyprus-tax.js');
const { defaultYear, getOpProfit } = await import('../../js/modules/dividends.js');
const { varianceToDate } = await import('../../js/modules/forecast.js');
const { changedFields, mergeById } = await import('../../js/core/form-merge.js');
const elec = await import('../../js/core/electricity.js');

const year = new Date().getFullYear();
const db = extra => ({ settings: {}, properties: [], tenants: [], payments: [], expenses: [], invoices: [], dividends: [], ...extra });

test('Home this month includes kept deposits and termination fees', () => {
  const pay = (id, type, amount) => ({ id, type, amount, currency: 'EUR', status: 'paid', date: '2026-03-10', stream: 'long_term_rental' });
  setDb(db({ payments: [pay('a', 'rental', 500), pay('b', 'deposit_withheld', 100), pay('c', 'termination_fee', 40)] }));
  const m = moneyData({ overdue: [] }, '2026-03-20');
  assert.equal(m.cur.rent, 500);
  assert.equal(m.cur.fees, 140);
  assert.equal(m.tot(m.cur), 640);
});

test('personal invoices stay out of company tax and dividend figures', () => {
  const inv = (id, extra) => ({ id, status: 'sent', issueDate: '2020-05-01', total: 100, subtotal: 100, currency: 'EUR', ...extra });
  setDb(db({ invoices: [inv('co'), inv('mine', { personal: true })] }));
  assert.deepEqual(getActualsForYear(2020).invs.map(i => i.id), ['co']);
  assert.equal(getOpProfit('2020').totalRevenue, 100);
});

test('Dividends opens on the current year despite a future booking', () => {
  const pay = (id, y) => ({ id, date: `${y}-01-15`, amount: 1, currency: 'EUR', status: 'paid' });
  setDb(db({ payments: [pay('now', year), pay('next', year + 1)] }));
  assert.equal(defaultYear(), String(year));
  setDb(db({ payments: [pay('old', year - 2), pay('next', year + 1)] }));
  assert.equal(defaultYear(), String(year - 2));
});

test('every forecast variance uses the to-date forecast', () => {
  const t = todayYmd();
  const [past, cur, future] = varianceToDate([
    { key: '2000-01', forecastRev: 100, actualRev: 80 },
    { key: t.slice(0, 7), forecastRev: 3100, actualRev: 0 },
    { key: '2999-01', forecastRev: 100, actualRev: 0 }
  ]);
  assert.equal(past.revVariance, -20);
  const dim = new Date(Date.UTC(+t.slice(0, 4), +t.slice(5, 7), 0)).getUTCDate();
  assert.ok(Math.abs(cur.fcToDate - 3100 * +t.slice(8, 10) / dim) < 1e-9);
  assert.equal(future.revVariance, 0);
});

test('a form saves only what was edited over a synced record', () => {
  assert.deepEqual(changedFields({ name: 'A', email: 'x' }, { name: 'A', email: 'y' }), { email: 'y' });
  const opened = [{ id: '1' }, { id: '2', folderId: null }];
  const latest = [{ id: '1' }, { id: '2', folderId: null }, { id: 'synced' }];
  const edited = [{ id: '2', folderId: 'f' }, { id: 'added' }];
  assert.deepEqual(mergeById(latest, opened, edited), [{ id: '2', folderId: 'f' }, { id: 'synced' }, { id: 'added' }]);
});

test('a reading window can close in the next month', () => {
  setDb(db({ electricityCycles: [] }));
  const p = { id: 'p', name: 'Flat', country: 'Hungary', electricity: { windowFrom: 28, windowTo: 3, startMonth: '2026-12' } };
  const [c] = elec.cyclesFor(p, '2027-01-02');
  assert.equal(c.windowFrom, '2026-12-28');
  assert.equal(c.windowTo, '2027-01-03');
  assert.equal(c.reading, 'open');
});

test('semicolons are escaped in calendar entry text', () => {
  setDb(db({ properties: [{ id: 'p', name: 'Flat; upstairs', country: 'Hungary', electricity: { windowFrom: 1, windowTo: 5 } }], electricityCycles: [], vendors: [] }));
  const ics = elec.buildCalendar('https://example.test/', addDaysYmd(todayYmd(), 0)).ics.replace(/\r\n /g, '');
  assert.match(ics, /SUMMARY:Electricity reading: Flat\\; upstairs/);
});
