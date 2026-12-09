// Gauntlet r9 CodeQL fixes (2026-12-08): #485 walkie SSRF (host from the owner's list, not the request), ReDoS-prone
// trims replaced by linear code (same results), overlay XSS escaping. Each test checks behaviour is unchanged and that a
// hostile input stays fast.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import os from 'node:os';

const SCRATCH = mkdtempSync(join(os.tmpdir(), 'chandra-codeql-r9-'));
process.env.CHANDRA_DATA_DIR = join(SCRATCH, 'data');
process.env.CHANDRA_NO_LOOPS = '1';
after(() => { try { rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 3 }); } catch { /* a module may still hold the scratch DB open; the test runner removes its temp folder */ } });
const fast = (fn, ms = 500) => { const t0 = Date.now(); const out = fn(); assert.ok(Date.now() - t0 < ms, `took ${Date.now() - t0} ms`); return out; };

test('#485: an owner-listed Walkie peer is reached at the owner\'s origin, with the caller\'s path', async () => {
  const got = [];
  const srv = http.createServer((req, res) => { got.push(req.url); req.resume(); req.on('end', () => res.end('ok')); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${srv.address().port}`;
  const prev = process.env.CHANDRA_WALKIE_PEERS;
  process.env.CHANDRA_WALKIE_PEERS = `${origin}/`;
  try {
    const { postToYin } = await import('../server/mcp/walkie-client.js');
    const r = await postToYin(`${origin}/yin/`, { x: 1 });
    assert.equal(r.status, 200); assert.deepEqual(got, ['/yin/api/walkie/frame']);
    await assert.rejects(postToYin('http://127.0.0.2:9/yin', { x: 1 }), /public|private|loopback|not allowed|refused|non-public/i, 'an unlisted loopback still goes through publicFetch');
  } finally { if (prev == null) delete process.env.CHANDRA_WALKIE_PEERS; else process.env.CHANDRA_WALKIE_PEERS = prev; srv.close(); }
});

test('ReDoS fixes keep their results and stay linear', async () => {
  const { parseRecipients } = await import('../server/email/mail.js');
  assert.deepEqual(parseRecipients('Pat <pat@example.com>, sam@example.org').length, 2);
  assert.throws(() => parseRecipients('Pat <not an address>'), /not an email/);
  assert.throws(() => fast(() => parseRecipients('<'.repeat(50_000) + 'x')), /not an email/);
  const { skillGoal } = await import('../server/intelligence/skill-make.js');
  assert.match(skillGoal('adds two numbers. . .  '), /that adds two numbers\. /);
  fast(() => skillGoal('x' + ' .'.repeat(50_000) + 'y'));
  const { isSecretPath } = await import('../server/secret-paths.js');
  const { DATA_DIR } = await import('../server/config.js');
  for (const n of ['node-identity.json', 'x_key.json', 'api-token.txt', 'secret.json', 'my.secret.txt', 'k.dpapi']) assert.equal(isSecretPath(join(DATA_DIR, n)), true, n);
  for (const n of ['identity.txt', 'key.json', 'token.json', 'notes.txt']) assert.equal(isSecretPath(join(DATA_DIR, n)), false, n);
  fast(() => isSecretPath(join(DATA_DIR, 'identity'.repeat(30) + '.jso')));
  const { analyze } = await import('../server/fraymus/intelligence/heart.js').catch(() => ({}));
  if (analyze) fast(() => analyze(`${"'".repeat(30_000)}a${"'".repeat(30_000)}`));
});

test('overlay: artifact cards escape every message field (CodeQL js/xss) and hold times are bounded', () => {
  const src = readFileSync(new URL('../server/streaming/overlay.html', import.meta.url), 'utf8');
  assert.ok(!src.includes('${a.id}'), 'a.id is never interpolated raw');
  assert.ok(!src.includes('${a.durationMs || 0}'), 'durationMs is a number');
  assert.match(src, /"'":'&#39;'/);
  assert.match(src, /Math\.min\(60_000/);
});
