// Run with: node --test scripts/tests/*.test.mjs
// An edit made offline that loses to someone else's later edit is kept in
// Sync conflicts instead of vanishing. Synthetic data only.
import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const gh = await import('../../js/core/github.js');
const cr = await import('../../js/core/crypto.js');

const T = Date.now() - 3600e3;            // last sync
const rec = (v, at) => ({ id: 'a', v, createdAt: T - 1000, updatedAt: at });
const db = (v, at, extra) => ({ payments: [rec(v, at)], ...extra });
const mine   = () => db('mine', T + 10, { _syncedAt: T });
const theirs = () => db('theirs', T + 20);

test('load: an overtaken offline edit is recorded and marked for pushing', () => {
  const m = gh.mergeLocalPending(theirs(), mine());
  assert.equal(m.payments[0].v, 'theirs');
  assert.equal(m.syncConflicts?.length, 1);
  assert.equal(m.syncConflicts[0].lostVersion.v, 'mine');
  assert.equal(m._hasLocalChanges, true);
});

test('load: nothing is recorded for a record not edited since the last sync', () => {
  const m = gh.mergeLocalPending(theirs(), db('old', T - 10, { _syncedAt: T }));
  assert.equal(m.syncConflicts, undefined);
  assert.equal(m._hasLocalChanges, false);
});

test('resync (load failed offline, then reconnected) records it too', () => {
  const m = gh.resyncDb(theirs(), mine());
  assert.equal(m.payments[0].v, 'theirs');
  assert.equal(m.syncConflicts?.[0].lostVersion.v, 'mine');
  assert.equal(m._staleFetch, true);
});

test('pending-edits journal older than what was loaded is recorded once', async () => {
  const { key } = await cr.generateDataKey();
  cr.setBootstrapDataKey(key);
  const j = { records: { payments: [rec('mine', T + 10)] } };
  localStorage.setItem('bt_pending_closed-tab', JSON.stringify(await cr.encryptJsonToEnvelope(j)));
  const loaded = theirs();
  assert.equal(await gh.applyPendingJournals(loaded), 1);
  assert.equal(loaded.payments[0].v, 'theirs');
  assert.equal(loaded.syncConflicts?.[0].lostVersion.v, 'mine');
  assert.equal(await gh.applyPendingJournals(loaded), 0);
  assert.equal(loaded.syncConflicts.length, 1);
  localStorage.removeItem('bt_pending_closed-tab');
});
