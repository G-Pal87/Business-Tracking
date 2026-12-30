import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientOf, businessOf } from '../../js/core/issued-details.js';
import { state } from '../../js/core/state.js';
import { upsert, keepBusinessDetails } from '../../js/core/data.js';

const client = { id: 'c', name: 'Made Up Ltd', vatNumber: '' };
const reset = () => {
  state.db = { clients: [{ ...client }], invoices: [
    { id: 'old', clientId: 'c', status: 'paid' },
    { id: 'draft', clientId: 'c', status: 'draft' },
    { id: 'file', clientId: 'c', status: 'paid', source: 'pdf_import' }
  ] };
  state._ix = null;
};
const inv = id => state.db.invoices.find(i => i.id === id);

test('adding a VAT number leaves the issued invoice without one', () => {
  reset();
  const changed = { ...client, vatNumber: 'XX000' };
  upsert('clients', changed);
  assert.equal(clientOf(inv('old'), changed).vatNumber, '');
  assert.equal(clientOf(inv('draft'), changed).vatNumber, 'XX000');
  assert.equal(inv('file').issuedTo, undefined);
  upsert('clients', { ...client, vatNumber: 'XX111' });
  assert.equal(clientOf(inv('old'), changed).vatNumber, '');
});

test('a business change is kept off issued invoices too', () => {
  reset();
  const before = { name: 'Made Up Co', iban: '', invoiceTemplate: 'standard' };
  const after = { ...before, iban: 'XX12', invoiceTemplate: 'minimal' };
  keepBusinessDetails(before, after);
  const shown = businessOf(inv('old'), after);
  assert.deepEqual([shown.iban, shown.invoiceTemplate], ['', 'minimal']);
});
