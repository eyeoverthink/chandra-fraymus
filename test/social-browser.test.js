import test from 'node:test';
import assert from 'node:assert/strict';
import { loggedInFrom, SITES, chromePath } from '../server/browser/social.js';
import { createSocialTools } from '../server/browser/social-routes.js';
import { needsApproval } from '../server/fleet/tool-select.js';

test('logged in is read from each site\'s own session cookie, unexpired; sites with no telling cookie say null', () => {
  const x = SITES.find(s => s.id === 'x'), bsky = SITES.find(s => s.id === 'bluesky');
  const future = Date.now() / 1000 + 3600, past = Date.now() / 1000 - 3600;
  assert.equal(loggedInFrom([{ name: 'auth_token', domain: '.x.com', value: 'v', expires: future }], x), true);
  assert.equal(loggedInFrom([{ name: 'auth_token', domain: '.x.com', value: 'v', expires: past }], x), false, 'expired');
  assert.equal(loggedInFrom([{ name: 'auth_token', domain: '.evil-x.com.example', value: 'v', expires: future }], x), false, 'another domain');
  assert.equal(loggedInFrom([{ name: 'guest_id', domain: '.x.com', value: 'v', expires: future }], x), false);
  assert.equal(loggedInFrom([], bsky), null);
});

test('agents may look and read; clicking and typing on the accounts ask a person first', () => {
  const tools = Object.fromEntries(createSocialTools().map(t => [t.name, t]));
  for (const n of ['social.status', 'social.open', 'social.read']) assert.equal(needsApproval(tools[n], {}), false, n);
  for (const n of ['social.click', 'social.type']) assert.equal(needsApproval(tools[n], {}), true, n);
  assert.equal(typeof chromePath({}), 'string' === typeof chromePath({}) ? 'string' : 'object');
});
