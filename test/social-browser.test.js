import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loggedInFrom, SITES, chromePath, explainExit, profileLockPresent, openSocial, socialStatus, closeSocial, __testHooks } from '../server/browser/social.js';
import { createSocialTools } from '../server/browser/social-routes.js';
import { needsApproval } from '../server/fleet/tool-select.js';
import { declareReadOnly } from '../server/fleet/read-only-tools.js';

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
  const tools = Object.fromEntries(declareReadOnly(createSocialTools()).map(t => [t.name, t]));
  for (const n of ['social.status', 'social.read']) assert.equal(needsApproval(tools[n], {}), false, n);
  assert.equal(needsApproval(tools['social.open'], {}), true, 'round 11: opening a site in the logged-in browser is not a read');
  for (const n of ['social.click', 'social.type']) assert.equal(needsApproval(tools[n], {}), true, n);
  assert.equal(typeof chromePath({}), 'string' === typeof chromePath({}) ? 'string' : 'object');
});

function fakeBrowser() {
  const b = new EventEmitter(); b.connected = true;
  const proc = new EventEmitter(); proc.exitCode = null; proc.signalCode = null;
  const pages = [];
  const mk = () => { const p = new EventEmitter(); let u = 'about:blank'; p.url = () => u; p.title = async () => ''; p.isClosed = () => false; p.bringToFront = async () => {}; p.goto = async x => { u = x; }; p.once = p.once.bind(p); p.createCDPSession = async () => ({ send: async () => ({ cookies: [] }), detach: async () => {} }); pages.push(p); return p; };
  const first = mk();
  b.process = () => proc; b.targets = () => [{ type: () => 'page', page: async () => first }];
  b.newPage = async () => mk();
  b.close = async () => { b.connected = false; b.emit('disconnected'); };
  b.crash = code => { proc.exitCode = code; proc.emit('exit', code, null); b.connected = false; b.emit('disconnected'); };
  b.pages = pages;
  return b;
}

test('a Chrome that quits right after opening is reported with its exit code, and a profile lock is named as the likely cause', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'social-prof-'));
  try {
    writeFileSync(join(dir, 'SingletonLock'), 'x');
    assert.equal(profileLockPresent(dir), true);
    const b = fakeBrowser();
    __testHooks({ launch: async () => b, dir });
    await openSocial('x');
    assert.equal((await socialStatus()).running, true);
    b.crash(21);
    await new Promise(r => setTimeout(r, 500));
    const st = await socialStatus();
    assert.equal(st.running, false);
    assert.equal(st.lastExit.code, 21);
    assert.equal(st.lastExit.immediate, true);
    assert.match(st.lastExit.reason, /closed right after opening \(exit 21\)/);
    assert.match(st.lastExit.reason, /Another Chrome was already using the social profile/);
    assert.equal(st.error, st.lastExit.reason);
  } finally { __testHooks({ launch: async () => { throw new Error('no browser in tests'); } }); rmSync(dir, { recursive: true, force: true }); }
});

test('without a lock the message says another Chrome or a crash; later exits say someone closed it; Close window is not an error', async () => {
  assert.match(explainExit({ ageMs: 500, code: 1 }), /usually another Chrome is using the profile or Chrome crashed/);
  assert.match(explainExit({ ageMs: 60_000, code: 0 }), /closed after 60 s/);
  assert.match(explainExit({ ageMs: 100, closedByUs: true }), /from Chandra/);
  const dir = mkdtempSync(join(tmpdir(), 'social-prof-'));
  try {
    const b = fakeBrowser();
    __testHooks({ launch: async () => b, dir });
    await openSocial('x');
    // a spare blank tab is kept so closing the site tab cannot end the browser, and it is not listed
    assert.ok(b.pages.length >= 2, 'a spare blank tab exists');
    const st = await socialStatus();
    assert.ok(st.tabs.every(t => t.url !== 'about:blank'));
    await closeSocial();
    await new Promise(r => setTimeout(r, 400));
    const after = await socialStatus();
    assert.match(after.lastExit.reason, /closed from Chandra/);
  } finally { __testHooks({ launch: async () => { throw new Error('no browser in tests'); } }); rmSync(dir, { recursive: true, force: true }); }
});
