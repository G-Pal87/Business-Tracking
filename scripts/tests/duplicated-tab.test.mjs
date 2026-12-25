// Run with: node --test scripts/tests/*.test.mjs
// A duplicated tab (sessionStorage copied) keeps its own recovery copy; a
// reload of the same tab still reuses its own.
import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const listeners = [];
globalThis.addEventListener = (type, fn) => listeners.push({ type, fn });

const cr = await import('../../js/core/crypto.js');
const { state, setDb } = await import('../../js/core/state.js');
const { key } = await cr.generateDataKey();
cr.setBootstrapDataKey(key);

const journals = () => [...Array(localStorage.length).keys()].map(i => localStorage.key(i)).filter(k => k.startsWith('bt_pending_')).sort();
// One "page load": a fresh copy of the module that writes its journal.
async function load(tag, id) {
  const before = listeners.length;
  const gh = await import(`../../js/core/github.js?${tag}`);
  setDb({ payments: [{ id, updatedAt: 2 }] });
  state.github.remoteDb = { payments: [] };
  state.dirty = true;
  gh.saveLocalCache(state.db);
  await gh.flushLocalCache();
  const own = listeners.slice(before);
  return { fire: type => own.filter(l => l.type === type).forEach(l => l.fn()) };
}

test('duplicated tab gets its own journal, a reload keeps it', async () => {
  const original = await load('original', 'p1');
  await load('duplicate', 'p2');          // sessionStorage as copied from the open original
  assert.equal(journals().length, 2);

  const before = journals();
  sessionStorage.clear();
  const tab = await load('tab', 'p3');
  const added = journals().filter(k => !before.includes(k));
  tab.fire('pagehide');                   // reload
  await load('tab-reloaded', 'p4');
  assert.equal(journals().length, before.length + added.length);
  assert.ok(original);
});
