// Run with: node --test scripts/tests/*.test.mjs
// Reading imported invoice PDFs, invoice numbering and Airbnb listing
// matching. Synthetic data only.
import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const { invoiceDateFrom, summaryLineKind, importedTax, nextSequence } = await import('../../js/core/invoice-import.js');
const { findListingProperty } = await import('../../js/core/listing-match.js');

test('invoice dates read day before month unless only the US order fits', () => {
  assert.equal(invoiceDateFrom('05/04/2026'), '2026-04-05');
  assert.equal(invoiceDateFrom('05.04.26'), '2026-04-05');
  assert.equal(invoiceDateFrom('04/25/2026'), '2026-04-25');
  assert.equal(invoiceDateFrom('2026-04-05'), '2026-04-05');
  assert.equal(invoiceDateFrom('5th April 2026'), '2026-04-05');
  assert.equal(invoiceDateFrom('31/02/2026'), '');
});

test('summary lines are not items', () => {
  for (const s of ['Total', 'Grand Total:', 'Net Total', 'Sub-total', 'Total (EUR)', 'Total excl. VAT', 'Balance due', 'Amount Due']) {
    assert.equal(summaryLineKind(s), 'total', s);
  }
  for (const s of ['VAT 19%', 'Tax @ 19 %', 'Total VAT']) assert.equal(summaryLineKind(s), 'tax', s);
  for (const s of ['Tax consulting services', 'VAT return preparation', 'Total care package', 'Consulting']) {
    assert.equal(summaryLineKind(s), 'item', s);
  }
});

test('tax is added only when the amounts do not already include it', () => {
  assert.equal(importedTax(1000, 190, [1000, 1190]), 190);
  assert.equal(importedTax(1000, 190, []), 190);
  assert.equal(importedTax(1190, 190, [1190]), 0);
  assert.equal(importedTax(1000, 1000, []), 0);
});

test('a year-prefixed custom number does not jump the sequence', () => {
  assert.equal(nextSequence(['2026-005'], '2026'), 6);
  assert.equal(nextSequence(['3', '4_ACME_010126', 'INV-9', '2025-088'], '2026'), 5);
  assert.equal(nextSequence([], '2026'), 1);
});

test('a listing matches whole words, longest name first', () => {
  const props = [{ name: 'Apt 1' }, { name: 'Sea View' }, { name: 'Sea View 2' }, { name: 'Loft', airbnbListingName: 'Sunny place' }];
  assert.equal(findListingProperty(props, 'Apt 12 by the beach'), null);
  assert.equal(findListingProperty(props, 'Apt 1 by the beach').name, 'Apt 1');
  assert.equal(findListingProperty(props, 'Lovely Sea View 2 flat').name, 'Sea View 2');
  assert.equal(findListingProperty(props, 'sunny  place').name, 'Loft');
  assert.equal(findListingProperty(props, ''), null);
});

test('a currency sign in front of a figure belongs to that figure', async () => {
  const { findAmountsInText } = await import('../../js/core/csv.js');
  const v = s => findAmountsInText(s).map(a => a.value);
  assert.deepEqual(v('Consulting 10.00 €100.00 €1,000.00'), [100, 1000]);
  assert.deepEqual(v('Consulting 10.00 € 100.00 € 1,000.00'), [100, 1000]);
  assert.deepEqual(v('Consulting 10 100,00 € 1.000,00 €'), [100, 1000]);
  assert.deepEqual(v('Paid 100,00 € on time'), [100]);
});
