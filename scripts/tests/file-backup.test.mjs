// Second copies of uploaded files. Synthetic paths only.
// Run: node --test scripts/tests/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { planFileBackup, backUpFiles } from '../file-backup.mjs';

const e = (path, sha) => ({ path, sha });
const apply = (entries, changes) => {
  const m = new Map(entries.map(x => [x.path, x.sha]));
  for (const c of changes) c.sha === null ? m.delete(c.path) : m.set(c.path, c.sha);
  return [...m].map(([path, sha]) => ({ path, sha }));
};
const paths = entries => entries.map(x => `${x.path}=${x.sha}`).sort();

test('copies uploads only, and does nothing when nothing changed', () => {
  const start = [e('Properties/p/d.enc', '1'), e('Clients/c/d.enc', '2'), e('People/x/d.enc', '3'),
    e('invoices/a.pdf', '4'), e('expenses/receipts/r.jpg', '5'),
    e('invoices/backup/a.pdf', '4'), e('Properties/backup/p/d.enc', '1'),
    e('data/db.json', '6'), e('backups/bt-backup-2024-01-01.json', '7')];
  const after = apply(start, planFileBackup(start, '2024-01-01'));
  assert.deepEqual(after.map(x => x.path).filter(p => p.startsWith('file-backups/')).sort(), [
    'file-backups/current/Clients/c/d.enc', 'file-backups/current/People/x/d.enc',
    'file-backups/current/Properties/p/d.enc', 'file-backups/current/expenses/receipts/r.jpg',
    'file-backups/current/invoices/a.pdf'
  ]);
  assert.deepEqual(planFileBackup(after, '2024-01-02'), []);
});

test('a deleted or replaced file is set aside, then dropped after 90 days', () => {
  let entries = [e('Properties/p/a.enc', '1'), e('Properties/p/b.enc', '2')];
  entries = apply(entries, planFileBackup(entries, '2024-01-01'));
  entries = entries.filter(x => x.path !== 'Properties/p/a.enc');               // deleted
  entries = entries.map(x => x.path === 'Properties/p/b.enc' ? e(x.path, '3') : x); // replaced
  entries = apply(entries, planFileBackup(entries, '2024-01-02'));
  assert.deepEqual(paths(entries), [
    'Properties/p/b.enc=3',
    'file-backups/current/Properties/p/b.enc=3',
    'file-backups/removed/2024-01-02/Properties/p/a.enc=1',
    'file-backups/removed/2024-01-02/Properties/p/b.enc=2'
  ]);
  assert.deepEqual(planFileBackup(entries, '2024-04-01'), [], 'day 90 is still kept');
  entries = apply(entries, planFileBackup(entries, '2024-04-02'));
  assert.deepEqual(paths(entries), ['Properties/p/b.enc=3', 'file-backups/current/Properties/p/b.enc=3']);
});

function fakeApi({ truncated = false, refuse = 0 } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const path = url.split('/repos/o/r/')[1];
    calls.push({ method: opts.method, path, body: opts.body && JSON.parse(opts.body) });
    const ok = body => ({ ok: true, status: 200, json: async () => body });
    if (path.startsWith('git/ref/')) return ok({ object: { sha: 'head' } });
    if (opts.method === 'GET' && path.startsWith('git/commits/')) return ok({ tree: { sha: 'tree' } });
    if (opts.method === 'GET') return ok({ truncated, tree: [{ type: 'blob', path: 'invoices/a.pdf', sha: '1' }, { type: 'tree', path: 'invoices', sha: 't' }] });
    if (opts.method === 'PATCH' && refuse-- > 0) return { ok: false, status: 422 };
    return ok({ sha: 'new' });
  };
  return { calls, run: () => backUpFiles({ api: 'x', repo: 'o/r', branch: 'data', token: 't', today: '2024-01-01', fetchImpl, wait: 0, log: () => {} }) };
}

test('writes one commit, never forced, and starts over if the app saved meanwhile', async () => {
  const api = fakeApi({ refuse: 1 });
  assert.equal(await api.run(), 1);
  const patches = api.calls.filter(c => c.method === 'PATCH');
  assert.equal(patches.length, 2);
  assert.ok(patches.every(p => p.body.force === false));
  assert.equal(api.calls.filter(c => c.path.startsWith('git/ref/')).length, 2, 're-read the branch');
  const tree = api.calls.find(c => c.method === 'POST' && c.path === 'git/trees').body;
  assert.equal(tree.base_tree, 'tree');
  assert.deepEqual(tree.tree, [{ path: 'file-backups/current/invoices/a.pdf', mode: '100644', type: 'blob', sha: '1' }]);
});

test('a cut-off file list changes nothing', async () => {
  const api = fakeApi({ truncated: true });
  await assert.rejects(api.run(), /cut off/);
  assert.equal(api.calls.filter(c => c.method !== 'GET').length, 0);
});
