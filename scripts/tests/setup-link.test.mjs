// Run with: node --test scripts/tests/*.test.mjs
// A setup link must not move where a configured device saves without asking.
import './_env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const gh = await import('../../js/core/github.js');
const { state } = await import('../../js/core/state.js');

const here = { owner: 'o', repo: 'r', branch: 'main', dbPath: 'data/db.json' };
const configured = () => Object.assign(state.github, here, { token: '' });

test('a different branch or file is confirmed, even without a token', () => {
  configured();
  for (const change of [{ branch: 'other' }, { dbPath: 'data/other.json' }, { repo: 'x' }]) {
    const p = gh.setupLinkPrompt({ ...here, ...change });
    assert.equal(p.ask, true, JSON.stringify(change));
    assert.equal(p.differs, true);
    assert.match(p.message, new RegExp(Object.values(change)[0]));
  }
});

test('same location needs no confirmation; a token or a new device keeps the old rule', () => {
  configured();
  assert.equal(gh.setupLinkPrompt(here).ask, false);
  assert.equal(gh.setupLinkPrompt(here, 'tok').ask, true);
  Object.assign(state.github, { owner: '', repo: '' });
  assert.equal(gh.setupLinkPrompt(here).ask, false);
  assert.equal(gh.setupLinkPrompt(here, 'tok').ask, true);
});

test('app.js uses it', () => {
  assert.match(readFileSync(new URL('../../js/app.js', import.meta.url), 'utf8'), /github\.setupLinkPrompt\(linkCfg, linkToken\)/);
});
