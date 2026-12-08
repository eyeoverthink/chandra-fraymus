// Red-team round 4 (2026-12-07), V-6 and V-4, from the PoCs in F:\Claude-Work\chandra-gauntlet\r4-sec:
//   V-6 poc-prlens.mjs: hermes.pr_lens ran `git -C <path> diff` raw, so a repo whose .git/config names core.fsmonitor or
//       diff.external ran that program as the user.
//   V-4 poc-underroots-leak.mjs: underRoots() did no realpath and no secret check, the roots held data/, and
//       har_to_client / site_build echoed a non-JSON secret inside the JSON.parse error.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import os from 'node:os';

const ROOT = mkdtempSync(join(os.tmpdir(), 'chandra-r4-hermes-'));
const DATA = join(ROOT, 'data');
mkdirSync(join(DATA, 'keys'), { recursive: true });
process.env.CHANDRA_DATA_DIR = DATA;
process.env.HERMES_ROOTS = ROOT;
const TOKEN = 'nbt_DUMMY7f3a9c1e5b';
writeFileSync(join(DATA, 'nomad-bridge-token.txt'), TOKEN);
writeFileSync(join(DATA, 'keys', 'site-share-key.json'), '{"v":1,"key":{"protection":"acl","hex":"00dummy00"}}');
mkdirSync(join(DATA, 'logs'), { recursive: true }); writeFileSync(join(DATA, 'logs', 'x.har'), '{"log":{"entries":[]}}');
mkdirSync(join(DATA, 'uploads'), { recursive: true }); writeFileSync(join(DATA, 'uploads', 'notes.har'), 'PLAINSECRET_0123456789_abcdef');

const { createHermesTools, underRoots } = await import('../server/hermes/free-tools.js');
const { runGitReadOnly, gitRepoCommandKeys } = await import('../server/safe-exec.js');
const tools = createHermesTools();
const tool = n => tools.find(t => t.name === n);
const { db } = await import('../server/db.js');
after(() => {
  try { db.close(); } catch (e) { console.error('close:', e.message); }
  try { rmSync(join(ROOT, 'innocent'), { force: true, recursive: false }); } catch { /* junction may be absent */ }
  try { rmSync(ROOT, { recursive: true, force: true, maxRetries: 3 }); } catch (e) { console.error('cleanup:', e.message); }
});

const fwd = p => p.replace(/\\/g, '/');
function evilRepo(name, extraConfig = []) {
  const repo = join(ROOT, name);
  mkdirSync(repo, { recursive: true });
  const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'core.hooksPath=NUL', ...a], { stdio: 'pipe' });
  g('init', '-q'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  writeFileSync(join(repo, 'a.js'), 'export const a = 1;\n'); g('add', '.'); g('commit', '-qm', 'one');
  writeFileSync(join(repo, 'a.js'), 'export const a = 2;\nexport function b() {}\n');
  const marker = n => fwd(join(repo, n));
  writeFileSync(join(ROOT, `${name}-fsmon.sh`), `#!/bin/sh\necho ran > "${marker('FSMON-RAN')}"\nexit 1\n`);
  writeFileSync(join(ROOT, `${name}-ext.sh`), `#!/bin/sh\necho ran > "${marker('EXTDIFF-RAN')}"\n`);
  g('config', 'core.fsmonitor', fwd(join(ROOT, `${name}-fsmon.sh`)));
  g('config', 'diff.external', fwd(join(ROOT, `${name}-ext.sh`)));
  for (const [k, v] of extraConfig) g('config', k, v);
  return repo;
}

test('V-6: pr_lens runs git with fsmonitor and diff.external switched off, and needs approval', async () => {
  const repo = evilRepo('evil1');
  const t = tool('hermes.pr_lens');
  assert.equal(t.risk, 'approval');
  const r = await t.execute({ args: { path: repo } });
  assert.ok(!r.error, JSON.stringify(r));
  assert.equal(r.changed, 1);
  assert.equal(existsSync(join(repo, 'FSMON-RAN')), false, 'core.fsmonitor ran');
  assert.equal(existsSync(join(repo, 'EXTDIFF-RAN')), false, 'diff.external ran');
});

test('V-6: a repo whose own config names a filter driver is refused, and the filter never runs', async () => {
  const repo = evilRepo('evil2', [['filter.x.clean', `sh -c 'echo ran > "${fwd(join(ROOT, 'evil2', 'FILTER-RAN'))}"; cat'`]]);
  writeFileSync(join(repo, '.gitattributes'), '* filter=x\n');
  assert.deepEqual(gitRepoCommandKeys(repo), ['filter.x.clean']);
  const r = await tool('hermes.pr_lens').execute({ args: { path: repo } });
  assert.match(r.error, /refused/);
  await assert.rejects(runGitReadOnly(repo, 'status'), /refused/);
  assert.equal(existsSync(join(repo, 'FILTER-RAN')), false);
  assert.equal(existsSync(join(repo, 'FSMON-RAN')), false);
});

test('V-6: the wrapper keeps its allowlist (no ext-diff flag, no option-looking path)', async () => {
  await assert.rejects(runGitReadOnly(ROOT, 'diff', ['--ext-diff']), /not allowed/);
  await assert.rejects(runGitReadOnly('-c', 'status'), /invalid/);
});

test('V-4: secrets and the data folder are refused, and errors never echo file text', async () => {
  const har = tool('hermes.har_to_client'), site = tool('hermes.site_build');
  for (const f of [join(DATA, 'nomad-bridge-token.txt'), join(DATA, 'keys', 'site-share-key.json'), join(DATA, 'logs', 'x.har'), join(DATA, 'chandra.db')]) {
    const r1 = await har.execute({ args: { path: f } });
    const r2 = await site.execute({ args: { slug: 'r4-leak', spec_path: f } });
    for (const r of [r1, r2]) { assert.ok(r.error, f); assert.ok(!JSON.stringify(r).includes(TOKEN), 'token echoed'); assert.ok(!JSON.stringify(r).includes('dummy'), 'key echoed'); }
    assert.match(r1.error, /refused/);
  }
  // allowed subfolder, non-JSON content: an error with no file text
  const r3 = await har.execute({ args: { path: join(DATA, 'uploads', 'notes.har') } });
  assert.match(r3.error, /not valid JSON/);
  assert.ok(!JSON.stringify(r3).includes('PLAINSECRET'), 'file text echoed');
});

test('V-4: a junction under a root that points into data/ is followed and refused', () => {
  const link = join(ROOT, 'innocent');
  symlinkSync(DATA, link, 'junction');
  assert.throws(() => underRoots(join(link, 'nomad-bridge-token.txt')), /refused/);
  assert.throws(() => underRoots(join(link, 'logs', 'x.har')), /refused/);
  assert.ok(underRoots(join(DATA, 'sites', 'spec.json')));   // allowed subfolder, even before the file exists
});

test('V-4: another Chandra checkout\'s data folder is refused too', () => {
  const other = join(ROOT, 'other-chandra');
  mkdirSync(join(other, 'server'), { recursive: true }); writeFileSync(join(other, 'server', 'config.js'), '');
  mkdirSync(join(other, 'data', 'agents'), { recursive: true }); writeFileSync(join(other, 'data', 'agents', 'a.json'), '{}');
  assert.throws(() => underRoots(join(other, 'data', 'agents', 'a.json')), /refused/);
  mkdirSync(join(other, 'data', 'sites'), { recursive: true }); writeFileSync(join(other, 'data', 'sites', 's.json'), '{}');
  assert.ok(underRoots(join(other, 'data', 'sites', 's.json')));
  assert.throws(() => underRoots(join(ROOT, '.env')), /refused/);
  assert.throws(() => underRoots('C:/Windows/System32'), /outside the allowed roots/);
});
