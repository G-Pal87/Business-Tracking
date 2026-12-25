// Run with: node --test scripts/tests/*.test.mjs
// While no encryption key is stored on a device nothing survives a reload: the
// app says so, and saves what is in memory as soon as that changes.
import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const gh = await import('../../js/core/github.js');
const cr = await import('../../js/core/crypto.js');
const { state, setDb } = await import('../../js/core/state.js');

test('warns without a stored key, then saves once one is set up', async () => {
  setDb({ users: [{ id: 'usr_test', username: 'test' }] });
  assert.match(gh.unsavedDeviceWarning(), /reload.*lost.*new account/);

  await cr.unlockOnLogin('synthetic-password-123');
  const { key } = await cr.generateDataKey();
  await cr.installDataKey(key);
  assert.equal(gh.unsavedDeviceWarning(), '');
  await gh.flushLocalCache();
  assert.ok(localStorage.getItem('bt_db_cache'), 'the account is now in the local cache');
});

test('app.js shows the warning', async () => {
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(new URL('../../js/app.js', import.meta.url), 'utf8'), /github\.unsavedDeviceWarning\(\)/);
});
