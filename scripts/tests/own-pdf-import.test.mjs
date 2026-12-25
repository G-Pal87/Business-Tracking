import { test } from 'node:test';
import assert from 'node:assert/strict';
import { headerFromLines, splitQuantity } from '../../js/core/invoice-import.js';

// Text lines as read back from the four PDF designs (made-up invoice).
const designs = {
  standard: ['INVOICE Invoice No', '2026-007', 'Owner', 'Issued', 'Mar 5, 2026', 'Due', 'Apr 4, 2026'],
  luxury: ['Your Company Invoice', '#2026-007', 'B I L L E D T O I S S U E D D U E', 'Mar 5, 2026 Apr 4, 2026'],
  corporate: ['INVOICE', 'No. 2026-007', 'Issued: Mar 5, 2026 • Due: Apr 4, 2026'],
  minimal: ['INVOICE #2026-007', 'Owner Issued Mar 5, 2026', 'Due Apr 4, 2026']
};

test('the issue date is found on every design', () => {
  for (const [name, lines] of Object.entries(designs)) assert.equal(headerFromLines(lines).date, '2026-03-05', name);
});

test('the invoice number is found where it is not beside the word Invoice', () => {
  for (const name of ['standard', 'luxury', 'corporate']) assert.equal(headerFromLines(designs[name]).number, '2026-007', name);
});

test('quantity and unit are read from a line', () => {
  assert.deepEqual(splitQuantity('Made-up consulting 4 project'), { description: 'Made-up consulting', quantity: 4, unit: 'project' });
  assert.deepEqual(splitQuantity('Sample support 2.5 day'), { description: 'Sample support', quantity: 2.5, unit: 'day' });
  assert.deepEqual(splitQuantity('Sample support 3 hour(s)'), { description: 'Sample support', quantity: 3, unit: 'hour' });
  assert.equal(splitQuantity('Phase 2 review'), null);
});
