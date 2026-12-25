// Forecast Analysis: variance compares only income that has a forecast.
// Synthetic inline data only. Run: node --test scripts/tests/*.test.mjs
import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.getComputedStyle = globalThis.getComputedStyle || (() => ({ getPropertyValue: () => '' }));
document.documentElement = document.documentElement || { style: {} };

const { setDb } = await import('../../js/core/state.js');
const { _calculateDashboardData } = await import('../../js/modules/analytics-forecast.js');

const month = revenue => ({ revenue });
const pay = (id, propertyId, date, amount) => ({ id, propertyId, date, amount, currency: 'EUR', status: 'paid', stream: 'short_term_rental' });

test('income with no forecast does not turn a shortfall into "ahead"', () => {
  setDb({
    settings: {},
    properties: [
      { id: 'a', name: 'With forecast', type: 'short_term', currency: 'EUR', owner: 'both' },
      { id: 'b', name: 'No forecast', type: 'short_term', currency: 'EUR', owner: 'both' }
    ],
    tenants: [], expenses: [], invoices: [],
    forecasts: [
      { id: 'f', type: 'property', entityId: 'a', year: 2024, months: { '2024-01': month(1000) } },
      { id: 's', type: 'service', entityId: 'customer_success', year: 2024, months: { '2024-01': month(500) } }
    ],
    payments: [
      pay('p1', 'a', '2024-01-10', 890),
      pay('p2', 'a', '2024-02-10', 300),  // month without a forecast
      pay('p3', 'b', '2024-01-10', 250)   // property without a forecast
    ]
  });
  const d = _calculateDashboardData({ start: '2024-01-01', end: '2024-12-31' });

  assert.equal(d.actualRev, 1440, 'the Actual Revenue figure still counts everything');
  assert.equal(d.actualRevCmp, 890);
  assert.equal(d.forecastRevToDate, 1500);
  assert.equal(d.variance, -610);
  assert.ok(d.variancePct < 0);

  const jan = d.monthlyBreakdown.find(m => m.key === '2024-01');
  const feb = d.monthlyBreakdown.find(m => m.key === '2024-02');
  assert.equal(jan.actRev, 1140);
  assert.equal(jan.actRevCmp, 890);
  assert.equal(jan.variance, -610);
  assert.equal(feb.actRevCmp, 0);
  assert.equal(feb.variance, 0);
  assert.ok(Math.abs(d.mape - (610 / 1500) * 100) < 1e-9, 'accuracy uses the same comparison');

  const a = d.propertyBreakdown.find(r => r.propId === 'a');
  const b = d.propertyBreakdown.find(r => r.propId === 'b');
  assert.equal(a.actRev, 1190);
  assert.equal(a.variance, -110);
  assert.equal(b.variance, 0);

  const str = d.streamBreakdown.find(s => s.key === 'short_term_rental');
  assert.equal(str.actRev, 1440);
  assert.equal(str.variance, -110);
});

test('paid service invoices count against that stream\'s forecast month', () => {
  setDb({
    settings: {}, properties: [], tenants: [], expenses: [], payments: [],
    forecasts: [{ id: 's', type: 'service', entityId: 'customer_success', year: 2024, months: { '2024-01': month(500) } }],
    invoices: [
      { id: 'i1', stream: 'customer_success', status: 'paid', issueDate: '2024-01-05', total: 600, currency: 'EUR' },
      { id: 'i2', stream: 'marketing_services', status: 'paid', issueDate: '2024-01-05', total: 900, currency: 'EUR' }
    ]
  });
  const d = _calculateDashboardData({ start: '2024-01-01', end: '2024-12-31' });
  assert.equal(d.actualRev, 1500);
  assert.equal(d.actualRevCmp, 600);
  assert.equal(d.variance, 100);
});
