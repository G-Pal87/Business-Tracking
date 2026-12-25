// Run with: node --test scripts/tests/*.test.mjs
// A push from a session that never managed to read db.json (the startup pull
// failed) must not overwrite what others changed since. Synthetic data only,
// against an in-memory stand-in for the GitHub Contents API.
import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

const gh = await import('../../js/core/github.js');
const cr = await import('../../js/core/crypto.js');
const { state, setDb } = await import('../../js/core/state.js');

let remote = null;   // { sha, content }
let failReads = false;
let seq = 0;
let puts = 0;
globalThis.fetch = async (url, opts = {}) => {
  const res = (status, body) => ({
    status, ok: status >= 200 && status < 300,
    headers: { get: () => null }, json: async () => body, text: async () => JSON.stringify(body)
  });
  if ((opts.method || 'GET') === 'GET') {
    if (failReads) return res(500, {});
    return remote ? res(200, { sha: remote.sha, content: remote.content }) : res(404, {});
  }
  const body = JSON.parse(opts.body);
  if (body.sha !== remote.sha) return res(409, {});
  puts++;
  remote = { sha: `sha${++seq}`, content: body.content };
  return res(200, { content: { sha: remote.sha } });
};

async function setRemote(db) {
  const env = await cr.encryptJsonToEnvelope(db);
  remote = { sha: `sha${++seq}`, content: Buffer.from(JSON.stringify(env)).toString('base64') };
}
const readRemote = () => cr.decryptEnvelopeToJson(JSON.parse(Buffer.from(remote.content, 'base64').toString()));

Object.assign(state.github, { owner: 'o', repo: 'r', token: 't', branch: 'main', dbPath: 'data/db.json' });
const { key } = await cr.generateDataKey();
cr.setBootstrapDataKey(key);

const H = 3600e3;
const T = Date.now();
const rec = (id, extra, at) => ({ id, ...extra, createdAt: T - 10 * H, updatedAt: at ?? T - 10 * H });
const base = () => ({
  payments: [rec('p1', { status: 'pending' }), rec('p2', { amount: 50 })],
  settings: { rate: 1, name: 'x' }, _tombstones: {}, _mtimes: { settings: T - 10 * H }
});
const theirs = () => {
  const db = base();
  db.payments[0] = rec('p1', { status: 'paid' }, T - H);
  db.payments.push({ id: 'p3', amount: 9, createdAt: T - H, updatedAt: T - H });
  db.settings = { rate: 2, name: 'x' };
  db._mtimes = { settings: T - H };
  return db;
};
function startFromCache(cache) {
  gh.clearConfig();
  Object.assign(state.github, { owner: 'o', repo: 'r', token: 't', branch: 'main', dbPath: 'data/db.json' });
  gh.forgetDbRevision(); // each case starts as a fresh device
  setDb(cache);
}

test('stale device keeps its own edit and leaves the others\' newer ones', async () => {
  await setRemote(theirs());
  startFromCache({ ...base(), _syncedAt: T - 9 * H, _syncedPlain: { settings: base().settings } });
  state.db.payments[1] = { ...state.db.payments[1], amount: 55, updatedAt: Date.now() };
  state.db.payments.push({ id: 'mine', amount: 1, createdAt: Date.now(), updatedAt: Date.now() });
  state.dirty = true;
  await gh.pushDb('t');
  const out = await readRemote();
  const by = Object.fromEntries(out.payments.map(p => [p.id, p]));
  assert.equal(by.p1.status, 'paid');
  assert.equal(by.p2.amount, 55);
  assert.ok(by.p3 && by.mine);
  assert.equal(out.settings.rate, 2);
  assert.equal(state.db.payments.find(p => p.id === 'p1').status, 'paid');
});

test('nothing is pushed when GitHub cannot be read first', async () => {
  await setRemote(theirs());
  startFromCache({ ...base(), _syncedAt: T - 9 * H });
  const before = puts;
  failReads = true;
  try { await assert.rejects(gh.pushDb('t')); } finally { failReads = false; }
  assert.equal(puts, before);
});

test('never-synced data keeps its own records and does not revert newer ones', async () => {
  await setRemote(theirs());
  const cache = base();
  cache.payments.push(rec('old-local', { amount: 3 }));
  startFromCache(cache);
  await gh.pushDb('t');
  const out = await readRemote();
  const by = Object.fromEntries(out.payments.map(p => [p.id, p]));
  assert.equal(by.p1.status, 'paid');
  assert.ok(by['old-local'] && by.p3);
  assert.equal(out.settings.rate, 2);
});

// The key-change screen downloads db.json only to check the connection.
test('a connection check before any successful read does not let a push revert newer changes', async () => {
  await setRemote(theirs());
  startFromCache({ ...base(), _syncedAt: T - 9 * H, _syncedPlain: { settings: base().settings } });
  await gh.checkRemote();
  assert.ok(state.db.payments.some(p => p.id === 'p3'));
  state.dirty = true;
  await gh.pushDb('t');
  const out = await readRemote();
  assert.equal(out.payments.find(p => p.id === 'p1').status, 'paid');
  assert.ok(out.payments.some(p => p.id === 'p3'));
});

test('a connection check leaves the merge base alone, so others\' changes are not read as deleted here', async () => {
  await setRemote(base());
  startFromCache({ ...base(), _syncedAt: T - 9 * H, _syncedPlain: { settings: base().settings } });
  await gh.checkRemote();           // first read: base and data match
  await setRemote(theirs());
  await gh.checkRemote();           // check again after someone else saved
  state.db.payments[1] = { ...state.db.payments[1], amount: 55, updatedAt: Date.now() };
  state.dirty = true;
  await gh.pushDb('t');
  const out = await readRemote();
  const by = Object.fromEntries(out.payments.map(p => [p.id, p]));
  assert.equal(by.p1.status, 'paid');
  assert.equal(by.p2.amount, 55);
  assert.ok(by.p3);
});

// Settings → GitHub → "Save & Pull", e.g. after pasting a new token.
const here = { owner: 'O', repo: 'r', branch: 'main', dbPath: 'data/db.json' };
for (const hadBase of [true, false]) {
  test(`Save & Pull on the same repository keeps unsaved edits (${hadBase ? 'after' : 'without'} a successful read)`, async () => {
    await setRemote(base());
    startFromCache({ ...base(), _syncedAt: T - 9 * H, _syncedPlain: { settings: base().settings } });
    if (hadBase) await gh.checkRemote();
    state.db.payments.push({ id: 'mine', amount: 1, createdAt: Date.now(), updatedAt: Date.now() });
    state.dirty = true;
    await setRemote(theirs());
    assert.equal(await gh.pullKeepingLocal(here), true);
    assert.ok(state.db.payments.some(p => p.id === 'mine'), 'unsaved edit still here');
    await gh.pushDb('t');
    const by = Object.fromEntries((await readRemote()).payments.map(p => [p.id, p]));
    assert.ok(by.mine && by.p3);
    assert.equal(by.p1.status, 'paid');
  });
}

test('Save & Pull leaves the replace decision to the screen for another repository or never-synced data', async () => {
  await setRemote(theirs());
  startFromCache({ ...base(), _syncedAt: T - 9 * H });
  assert.equal(await gh.pullKeepingLocal({ ...here, repo: 'other' }), false);
  startFromCache(base());
  assert.equal(await gh.pullKeepingLocal(here), false);
});
