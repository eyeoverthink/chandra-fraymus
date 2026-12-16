// Sandboxed dynamic verification (DAST), unit tests (2026-12-12): the owner's dynamic section, the probe plan, the
// verdicts, the in-container probe program (run here on the host against a local app of this file's own), the repo
// copy's tar stream, and the Docker runner against a fake daemon (policy verified before start, cleanup on every
// path, quarantine when cleanup cannot be confirmed). No client code runs in this file.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, symlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { readDynamicConfig, splitStart, dastImage, fixtureHashOf } from '../server/security/dast/config.js';
import { buildPlan, fillPath, judge, analyseResponse, classify, verdictCounts, dynamicFindings, forgedTokens, entryKey } from '../server/security/dast/plan.js';
import { probeScript, parseProbeOutput } from '../server/security/dast/probe-script.js';
import { listTree, tarStream, skipped } from '../server/security/dast/tar.js';
import { createDastDockerRunner, verifyDastContainer, appCreateArgs, containerCommand, DAST_LIMITS } from '../server/security/dast/docker-runner.js';
import { annotateEntries, rowNote } from '../server/security/dast/evidence.js';

const PARENT = process.env.CHANDRA_DATA_DIR || tmpdir();
mkdirSync(PARENT, { recursive: true });
const SCRATCH = mkdtempSync(join(PARENT, 'sec-dast-'));
after(() => rmSync(SCRATCH, { recursive: true, force: true }));
let n = 0;
const seed = (files) => {
  const root = join(SCRATCH, `t${n++}`);
  for (const [rel, text] of Object.entries(files)) { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text); }
  return root;
};
const IMG = 'sha256:' + 'a'.repeat(64);
const cfgFile = (dynamic) => JSON.stringify({ dynamic });

// ── the owner's dynamic section ─────────────────────────────────────────────────────────────────────────────────────
test('config: a valid section is read as data (argv split without a shell, env only as written, fixture hash)', () => {
  const root = seed({ '.chandra-security.json': cfgFile({ start: 'node "src/my server.js" --quiet', port: 3000, env: { NODE_ENV: 'test', DB_FILE: '/tmp/t.db' }, params: { id: '1001' },
    users: [{ name: 'a', token: 'test-token-a', params: { id: '1001' } }, { name: 'b', token: 'test-token-b', params: { id: '2002' } }], fixtures: ['seed.sql'] }), 'seed.sql': 'insert 1;' });
  const { config, fixtureHash } = readDynamicConfig(root);
  assert.deepEqual(config.argv, ['node', 'src/my server.js', '--quiet']);
  assert.equal(config.port, 3000);
  assert.deepEqual(config.env, { NODE_ENV: 'test', DB_FILE: '/tmp/t.db' });
  assert.equal(config.users.length, 2);
  assert.match(fixtureHash, /^[a-f0-9]{64}$/);
  writeFileSync(join(root, 'seed.sql'), 'insert 2;');
  assert.notEqual(readDynamicConfig(root).fixtureHash, fixtureHash, 'a changed fixture file changes the fixture hash');
});

test('config: shell syntax, reserved env names, real-looking secrets, bad ports and outside fixtures are refused', () => {
  for (const bad of ['node a.js | tee x', 'node a.js && rm -rf /', 'sh -c $(whoami)', 'node a.js > out', '"unclosed']) assert.throws(() => splitStart(bad), /shell|quote/);
  const awsLike = ['AKIA', 'Q3EGRT7XWZ4MNPLK'].join('');
  const cases = [
    [{ start: 'node s.js', port: 80 }, /1024/],
    [{ start: 'node s.js', port: 3000, env: { PATH: '/evil' } }, /set by the sandbox/],
    [{ start: 'node s.js', port: 3000, env: { NODE_OPTIONS: '--require x' } }, /set by the sandbox/],
    [{ start: 'node s.js', port: 3000, env: { AWS_KEY: awsLike } }, /real credential/],
    [{ start: 'node s.js', port: 3000, fixtures: ['../outside.sql'] }, /outside the repo/],
    [{ start: 'node s.js', port: 3000, params: { id: '1/../2' } }, /one path segment/],
  ];
  for (const [dyn, re] of cases) assert.throws(() => readDynamicConfig(seed({ '.chandra-security.json': cfgFile(dyn) })), re, JSON.stringify(dyn));
  assert.throws(() => readDynamicConfig(seed({ 'x.js': '' })), (e) => e.status === 404);
  assert.throws(() => readDynamicConfig(seed({ '.chandra-security.json': '{"publicData": []}' })), (e) => e.status === 404 && /no "dynamic" section/.test(e.message));
});

test('config: the image must be an immutable sha256 id (a tag or nothing is refused)', () => {
  assert.equal(dastImage({}).ok, false);
  assert.match(dastImage({}).why, /not set/);
  assert.match(dastImage({ CHANDRA_DAST_IMAGE_NODE: 'node:22-slim' }).why, /immutable sha256/);
  assert.match(dastImage({ CHANDRA_DAST_IMAGE_NODE: 'sha256:abc' }).why, /immutable sha256/);
  assert.deepEqual(dastImage({ CHANDRA_DAST_IMAGE_NODE: IMG }), { ok: true, image: IMG });
});

// ── plan and verdicts ───────────────────────────────────────────────────────────────────────────────────────────────
const INV = [
  { file: 's.js', line: 1, kind: 'listener', state: 'modelled' },
  { file: 's.js', line: 2, kind: 'route', state: 'public', method: 'GET', path: '/health' },
  { file: 's.js', line: 3, kind: 'route', state: 'gated', method: 'GET', path: '/patients/:id' },
  { file: 's.js', line: 4, kind: 'route', state: 'gated', method: 'POST', path: '/patients/:id/notes' },
  { file: 's.js', line: 5, kind: 'route', state: 'gap', method: 'GET', path: '/re/^x$/' },
];
const CFG = { argv: ['node', 's.js'], port: 3000, env: {}, params: {}, auth: { header: 'authorization', prefix: 'Bearer ', cookie: 'sid' },
  users: [{ name: 'a', token: 'tok-a', params: { id: '1001' } }, { name: 'b', token: 'tok-b', params: { id: '2002' } }] };

test('plan: every concrete route gets the stranger probes; cross-user and cross-site only where they apply', () => {
  assert.equal(fillPath('/a/:id/b/{doc}/<int:n>/*', { id: '7', doc: 'x y' }), '/a/7/b/x%20y/1/x');
  assert.equal(fillPath('/re/^x$/'), null);
  const plan = buildPlan(INV, CFG);
  const kinds = (line) => plan.probes.filter(p => p.key.startsWith(`s.js:${line}:`)).map(p => p.kind).sort();
  assert.deepEqual(kinds(2), ['baseline', 'no-credentials'], 'a public route: no forged tokens, no cross-site');
  assert.deepEqual(kinds(3), ['baseline', 'cross-user', 'expired-token', 'forged-token', 'no-credentials']);
  assert.deepEqual(kinds(4), ['baseline', 'cross-site-form', 'cross-user', 'expired-token', 'forged-token', 'no-credentials']);
  const cross = plan.probes.find(p => p.key.startsWith('s.js:3:') && p.kind === 'cross-user');
  assert.equal(cross.path, '/patients/2002');
  assert.equal(cross.headers.cookie, 'sid=tok-a', "user A's credential asks for user B's record");
  const csrf = plan.probes.find(p => p.kind === 'cross-site-form');
  assert.equal(csrf.headers['sec-fetch-site'], 'cross-site'); assert.match(csrf.headers['content-type'], /form-urlencoded/);
  assert.equal(plan.entries.find(e => e.line === 1).probed, false);
  assert.equal(plan.entries.find(e => e.line === 5).probed, false);
  const t = forgedTokens(0);
  assert.match(t.unsigned, /\.$/, 'the forged token has no signature');
  assert.ok(JSON.parse(Buffer.from(t.expired.split('.')[1], 'base64url')).exp < 0 + 1, 'the expired token is past its expiry');
});

const answer = (status, body = '', extra = {}) => ({ status, b64: Buffer.from(body).toString('base64'), bytes: Buffer.byteLength(body), ms: 1, ...extra });
const runPlan = (inv, cfg, responder) => {
  const plan = buildPlan(inv, cfg);
  const answers = {};
  for (const p of plan.probes) { const r = responder(p); if (r) answers[p.id] = analyseResponse(r); }
  return judge(plan, answers);
};
const v = (list, line) => list.find(x => x.line === line);

test('verdicts: refused, open (with the proving probe), inconclusive; bodies are reduced to hash, size and PHI types', () => {
  const ok = (p) => p.kind === 'baseline' || p.path === '/health' ? answer(200, '{"ok":1}') : answer(401, '{"error":"no"}');
  let list = runPlan(INV, CFG, ok);
  assert.equal(v(list, 3).verdict, 'verified-refused');
  assert.equal(v(list, 4).verdict, 'verified-refused');
  assert.equal(v(list, 2).verdict, 'public-by-design');
  assert.equal(v(list, 1).verdict, 'not-probed');
  // a forged token gets in: verified open, and the probe is named
  list = runPlan(INV, CFG, (p) => p.kind === 'forged-token' && p.path === '/patients/1001' ? answer(200, '{"name":"Jane Q. Patient","ssn":"123-45-6789"}') : ok(p));
  const open = v(list, 3);
  assert.equal(open.verdict, 'verified-open');
  assert.equal(open.proof.kind, 'forged-token');
  assert.ok(open.proof.phi.length > 0, 'patient-like data detected by type');
  const kept = JSON.stringify(open);
  assert.ok(!kept.includes('123-45-6789') && !kept.includes('Jane'), 'no body text is kept');
  assert.match(open.probes.find(p => p.kind === 'forged-token').sha256, /^[a-f0-9]{64}$/);
  // user A reads user B's record
  list = runPlan(INV, CFG, (p) => p.kind === 'cross-user' ? answer(200, '{}') : ok(p));
  assert.equal(v(list, 3).verdict, 'verified-open'); assert.equal(v(list, 3).proof.kind, 'cross-user');
  // CSRF: a cross-site form post with the cookie is accepted
  list = runPlan(INV, CFG, (p) => p.kind === 'cross-site-form' ? answer(302, '', { login: false }) : ok(p));
  assert.equal(v(list, 4).verdict, 'verified-open'); assert.equal(v(list, 4).proof.kind, 'cross-site-form');
  // a crash or timeout is inconclusive, never refused
  list = runPlan(INV, CFG, (p) => p.kind === 'no-credentials' && p.path === '/patients/1001' ? answer(500, 'boom') : ok(p));
  assert.equal(v(list, 3).verdict, 'inconclusive');
  list = runPlan(INV, CFG, (p) => p.kind === 'expired-token' && p.path === '/patients/1001' ? { status: null, error: 'timeout' } : ok(p));
  assert.equal(v(list, 3).verdict, 'inconclusive');
  // 404 to strangers counts as refused only when the right user gets in
  list = runPlan(INV, CFG, (p) => p.kind === 'baseline' ? answer(200) : answer(404));
  assert.equal(v(list, 3).verdict, 'verified-refused');
  list = runPlan(INV, CFG, () => answer(404));
  assert.equal(v(list, 3).verdict, 'inconclusive', 'a route nobody reaches proves nothing');
  // a redirect to a login page is a refusal; a public route that hands out patient data is open
  list = runPlan(INV, CFG, (p) => p.kind === 'baseline' ? answer(200) : p.path === '/health' ? answer(200, 'Patient: John Smith, DOB 01/02/1980, MRN 4455667') : answer(302, '', { login: true }));
  assert.equal(v(list, 3).verdict, 'verified-refused');
  assert.equal(v(list, 2).verdict, 'verified-open');
  assert.match(v(list, 2).why, /declared public, but/);
  assert.equal(classify('no-credentials', { status: 422 }), 'unclear');
  list = runPlan(INV, CFG, (p) => p.path === '/health' ? answer(200) : answer(403));
  assert.equal(v(list, 3).verdict, 'inconclusive', 'everything refused, the test user too: not proof the check works');
  assert.match(v(list, 3).why, /so was the test user's own request/);
  list = runPlan(INV, CFG, (p) => p.kind === 'baseline' ? answer(200) : answer(401));
  assert.equal(v(list, 2).verdict, 'verified-refused', 'a route the scan thought public that refuses strangers reads refused');
});

test('verdicts: counts, all-verified, findings at high that override a static "gated"', () => {
  const list = runPlan(INV, CFG, (p) => p.kind === 'no-credentials' && p.path === '/patients/1001' ? answer(200, '{}') : p.kind === 'baseline' ? answer(200) : answer(403));
  const c = verdictCounts(list);
  assert.equal(c.counts['verified-open'], 1);
  assert.equal(c.allVerified, false);
  const f = dynamicFindings(list, { runId: 'dyn-1' });
  assert.equal(f.length, 1); assert.equal(f[0].severity, 'high'); assert.equal(f[0].ruleId, 'dast/verified-open');
  assert.match(f[0].message, /overrides the static "gated"/);
  const brief = { valid: true, runId: 'dyn-1', verdicts: list, counts: c.counts, routes: c.routes, codeHash: 'c'.repeat(64), image: IMG, fixtureHash: 'f'.repeat(64) };
  const shown = annotateEntries(INV, brief, { override: true });
  assert.equal(shown.find(e => e.line === 3).state, 'gap');
  assert.equal(shown.find(e => e.line === 3).staticState, 'gated');
  const page = annotateEntries(INV, brief);
  assert.equal(page.find(e => e.line === 3).state, 'gated', 'the inventory page keeps the scanned state (it feeds the confirmation hash)');
  assert.equal(page.find(e => e.line === 3).dynamic.overrides, true);
  assert.match(rowNote(brief, 'gap'), /1 verified open/);
  const allOk = runPlan(INV.filter(e => e.line !== 5), CFG, (p) => p.kind === 'baseline' ? answer(200) : p.path === '/health' ? answer(200, '{"ok":true}') : answer(401));
  const c2 = verdictCounts(allOk);
  assert.equal(c2.allVerified, true);
  assert.match(rowNote({ ...brief, verdicts: allOk, counts: c2.counts, routes: c2.routes, allVerified: true }, 'no-gaps-found'), /Verified by dynamic probes/);
  assert.match(rowNote({ valid: false, runId: 'dyn-2', reset: { why: 'the code changed' } }), /no longer counts: the code changed/);
});

// ── the in-container probe program, run on the host against this file's own tiny server ─────────────────────────────
test('probe program: waits for the port, sends each request, prints one line each with status and a capped body', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/health') return res.end('{"ok":true}');
    if (req.url === '/big') return res.end('x'.repeat(20_000));
    if (req.url === '/login-wall') { res.writeHead(302, { location: '/login?next=/x' }); return res.end(); }
    if (req.headers.authorization === 'Bearer good') return res.end('{"id":1}');
    res.writeHead(401); res.end('{"error":"no"}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const probes = [
      { id: 'p0', method: 'GET', path: '/patients/1', headers: {} },
      { id: 'p1', method: 'GET', path: '/patients/1', headers: { authorization: 'Bearer good' } },
      { id: 'p2', method: 'GET', path: '/big', headers: {} },
      { id: 'p3', method: 'POST', path: '/login-wall', headers: { 'content-type': 'application/json' }, body: '{}' },
    ];
    const script = probeScript({ port, readyPath: '/health', readyMs: 5000, probes });
    assert.ok(!script.includes('${'), 'no template splice of plan values');
    const out = await new Promise((res, rej) => {
      const c = spawn(process.execPath, ['--input-type=module', '-'], { stdio: ['pipe', 'pipe', 'pipe'] });
      let o = '', e = '';
      c.stdout.on('data', d => { o += d; }); c.stderr.on('data', d => { e += d; });
      c.on('close', code => (code === 0 ? res(o) : rej(new Error(e))));
      c.stdin.end(script);
    });
    const parsed = parseProbeOutput(out);
    assert.equal(parsed.ready, true); assert.equal(parsed.done, true);
    assert.equal(parsed.answers.p0.status, 401);
    assert.equal(parsed.answers.p1.status, 200);
    assert.equal(parsed.answers.p2.truncated, true);
    assert.equal(Buffer.from(parsed.answers.p2.b64, 'base64').length, 8192, 'at most BODY_CAP bytes come back');
    assert.equal(parsed.answers.p2.bytes, 20_000);
    assert.equal(parsed.answers.p3.status, 302); assert.equal(parsed.answers.p3.login, true);
  } finally { server.close(); }
});

test('probe program: an app that never listens reads not-ready, and nothing is sent', async () => {
  const script = probeScript({ port: 1, readyMs: 600, probes: [{ id: 'p0', method: 'GET', path: '/', headers: {} }] });
  const out = await new Promise((res) => { const c = spawn(process.execPath, ['--input-type=module', '-'], { stdio: ['pipe', 'pipe', 'ignore'] }); let o = ''; c.stdout.on('data', d => { o += d; }); c.on('close', () => res(o)); c.stdin.end(script); });
  const parsed = parseProbeOutput(out);
  assert.equal(parsed.ready, false); assert.deepEqual(parsed.answers, {});
});

// ── the repo copy ───────────────────────────────────────────────────────────────────────────────────────────────────
/** Read a tar stream back: { path: { type, size, data } } honouring PAX path records. */
function untar(buf) {
  const out = {}; let i = 0, pax = null;
  while (i + 512 <= buf.length) {
    const h = buf.subarray(i, i + 512);
    if (h.every(b => b === 0)) break;
    const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(h.subarray(124, 136).toString('ascii').replace(/\0.*$/s, '').trim() || '0', 8);
    const type = String.fromCharCode(h[156]);
    let sum = 0; for (let k = 0; k < 512; k++) sum += (k >= 148 && k < 156) ? 32 : h[k];
    assert.equal(parseInt(h.subarray(148, 155).toString('ascii'), 8), sum, `checksum of ${name}`);
    const data = buf.subarray(i + 512, i + 512 + size);
    i += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') { pax = /\d+ path=(.*)\n/s.exec(data.toString('utf8'))[1]; continue; }
    out[pax || name] = { type, size, data: data.toString('utf8') }; pax = null;
  }
  return out;
}
test('tar: secrets, .git and symlinks are left out; long paths survive; the stream is deterministic', async () => {
  const deep = 'node_modules/' + 'very-long-package-name-segment/'.repeat(5) + 'index.js';
  const root = seed({ 'server.js': 'console.log(1)', '.env': 'SECRET=1', '.env.local': 'S=2', '.env.example': 'S=', 'id_rsa': 'k', 'cert.pem': 'p', '.npmrc': '//r/:_authToken=x',
    '.git/config': '[core]', '.ssh/known_hosts': 'h', [deep]: 'module.exports = 1', 'src/a.js': 'a' });
  let linked = false; try { symlinkSync(join(root, 'server.js'), join(root, 'link.js')); linked = true; } catch { /* no symlink rights on this machine */ }
  const tree = await listTree(root);
  const collect = async () => { const parts = []; for await (const c of tarStream(tree)) parts.push(Buffer.from(c)); return Buffer.concat(parts); };
  const a = await collect(), b = await collect();
  assert.ok(a.equals(b), 'deterministic');
  const files = untar(a);
  assert.equal(files['server.js'].data, 'console.log(1)');
  assert.equal(files[deep].data, 'module.exports = 1', 'a path longer than 100 bytes is carried by a PAX record');
  assert.ok(files['.env.example']);
  for (const gone of ['.env', '.env.local', 'id_rsa', 'cert.pem', '.npmrc', '.git/config', '.ssh/known_hosts', 'link.js']) assert.equal(files[gone], undefined, gone);
  if (linked) assert.equal(tree.left.links, 1);
  assert.equal(skipped('.env.production', false), true); assert.equal(skipped('.env.sample', false), false); assert.equal(skipped('.git', true), true);
});

// ── the Docker runner against a fake daemon ─────────────────────────────────────────────────────────────────────────
const ENGINE = { OSType: 'linux', ID: 'ENGINE:FAKE:1', ServerVersion: '27.0', MemoryLimit: true, SwapLimit: true, PidsLimit: true, CpuCfsQuota: true, Runtimes: { runc: {} }, SecurityOptions: ['name=seccomp,profile=builtin'] };
/** A fake Docker daemon: it applies create flags faithfully unless `tamper` edits the inspect result. */
function fakeDocker({ tamper = null, failOn = null, stickyVolume = false, probeOut = '{"type":"ready","ms":1}\n{"type":"done"}\n', exitOnStart = false, infoFails = false } = {}) {
  const log = [], containers = new Map(), volumes = new Set();
  const noSuch = (what) => Object.assign(new Error(`Error: No such ${what}`), { stderr: `Error response from daemon: No such ${what}` });
  const inspectOf = (c) => {
    const a = c.args, flag = (f) => a[a.indexOf(f) + 1];
    const imgAt = a.indexOf('/usr/bin/env', a.indexOf('--entrypoint')) + 1;
    const mount = /src=([^,]+),dst=([^,]+)(,readonly)?/.exec(flag('--mount') || '');
    const j = { Name: '/' + c.name, Id: 'c'.repeat(64), Image: a[imgAt], State: { Running: c.state === 'running', Status: c.state, ExitCode: c.state === 'exited' ? 1 : 0 },
      Config: { User: flag('--user') || '', WorkingDir: flag('--workdir') || '', Entrypoint: ['/usr/bin/env'], Cmd: a.slice(imgAt + 1), Volumes: null, Labels: {} },
      HostConfig: { ReadonlyRootfs: a.includes('--read-only'), Privileged: false, NetworkMode: flag('--network'), Binds: null, VolumesFrom: null,
        Mounts: mount ? [{ Type: 'volume', Source: mount[1], Target: mount[2], ReadOnly: !!mount[3] }] : [],
        Memory: 1073741824, MemorySwap: 1073741824, NanoCpus: 2e9, PidsLimit: 64, CapDrop: ['ALL'], CapAdd: null, Devices: [], PidMode: 'private', IpcMode: 'none', CgroupnsMode: 'private', Runtime: 'runc',
        UTSMode: '', UsernsMode: '', PublishAllPorts: false, PortBindings: {}, SecurityOpt: ['no-new-privileges'], LogConfig: { Type: 'none' }, Tmpfs: { '/tmp': 'rw,nosuid,nodev,noexec,size=64m,mode=1777' } },
      Mounts: mount ? [{ Type: 'volume', Name: mount[1], Destination: mount[2], RW: !mount[3] }] : [] };
    return tamper ? tamper(j, c) : j;
  };
  const execFileImpl = async (_bin, args) => {
    const a = args.slice(4); log.push(a.join(' '));
    if (failOn && failOn(a)) throw Object.assign(new Error('daemon error'), { stderr: 'daemon error' });
    const [cmd, sub] = a;
    if (cmd === 'info') { if (infoFails) throw new Error('cannot connect'); return { stdout: JSON.stringify(ENGINE) }; }
    if (cmd === 'image' && sub === 'inspect') return { stdout: a.slice(4).map(id => JSON.stringify({ Id: id, Os: 'linux', Config: {} })).join('\n') };
    if (cmd === 'volume' && sub === 'create') { volumes.add(a.at(-1)); return { stdout: a.at(-1) }; }
    if (cmd === 'volume' && sub === 'rm') { if (!stickyVolume) volumes.delete(a.at(-1)); return { stdout: '' }; }
    if (cmd === 'volume' && sub === 'inspect') { if (!volumes.has(a.at(-1))) throw noSuch('volume'); return { stdout: a.at(-1) }; }
    if (cmd === 'create') { const name = a[a.indexOf('--name') + 1]; containers.set(name, { name, args: a, state: 'created' }); return { stdout: 'c'.repeat(64) }; }
    if (cmd === 'container' && sub === 'inspect') { const c = containers.get(a.at(-1)); if (!c) throw noSuch('container'); return { stdout: a.includes('{{json .}}') ? JSON.stringify(inspectOf(c)) : c.name }; }
    if (cmd === 'start') { const c = containers.get(a.at(-1)); c.state = exitOnStart ? 'exited' : 'running'; return { stdout: c.name }; }
    if (cmd === 'rm') { const name = a.at(-1); const had = containers.delete(name); return { stdout: had ? name : '' }; }
    throw new Error(`unexpected docker ${a.join(' ')}`);
  };
  const spawnImpl = (_bin, args) => {
    const a = args.slice(4); log.push(a.join(' '));
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => { setImmediate(() => child.emit('close', null)); };
    let got = 0;
    child.stdin = new Writable({ write(chunk, _e, cb) { got += chunk.length; cb(); }, final(cb) {
      cb();
      setImmediate(() => {
        if (a[0] === 'exec') child.stdout.write(probeOut);
        child.stdout.end(); child.stderr.end();
        child.emit('close', a[0] === 'cp' && failOn && failOn(a) ? 1 : 0);
      });
    } });
    child.received = () => got;
    return child;
  };
  return { log, containers, volumes, execFileImpl, spawnImpl };
}
const repo = () => seed({ 'server.js': 'require("http").createServer().listen(3000)', '.env': 'REAL_SECRET=1' });
const runner = (d, extra = {}) => createDastDockerRunner({ image: IMG, execFileImpl: d.execFileImpl, spawnImpl: d.spawnImpl, cleanupTimeoutMs: 600, ...extra });
const RUN = { argv: ['node', 'server.js'], port: 3000, env: { NODE_ENV: 'test' }, script: 'probe' };

test('runner: the app container is created with the hardened flags, verified BEFORE start, probed by exec, and everything is removed', async () => {
  const d = fakeDocker();
  const out = await runner(d).run({ repoDir: repo(), ...RUN });
  assert.equal(out.termination, 'exit');
  assert.equal(out.isolationVerified, true);
  assert.equal(out.cleanup.confirmed, true);
  assert.equal(d.containers.size, 0); assert.equal(d.volumes.size, 0);
  const order = d.log.map(l => l.split(' ')[0] + (l.startsWith('container inspect') ? '-inspect' : ''));
  const create = d.log.find(l => l.startsWith('create --name fraymus-dast-') && !l.includes('copy'));
  for (const f of ['--network none', '--read-only', '--pull never', '--cap-drop ALL', '--security-opt no-new-privileges', '--user 65534:65534', '--memory 1g', '--memory-swap 1g', '--cpus 2', '--pids-limit 64', '--log-driver none', '--ipc none', ',readonly'])
    assert.ok(create.includes(f), `create has ${f}`);
  assert.ok(!/ -p | --publish|-v |--volume /.test(create), 'no published port and no bind mount');
  assert.ok(!create.includes('REAL_SECRET'));
  const startAt = d.log.findIndex(l => l.startsWith('start '));
  const firstInspect = d.log.findIndex(l => l.startsWith('container inspect --format {{json .}} fraymus-dast-'));
  assert.ok(firstInspect > -1 && firstInspect < startAt, 'the policy is inspected before start');
  assert.ok(d.log.some(l => /^exec -i --user 65534:65534 --workdir \/tmp fraymus-dast-\w+ \/usr\/local\/bin\/node --input-type=module -$/.test(l)));
  assert.ok(d.log.some(l => /^cp - fraymus-dast-copy-\w+:\/app$/.test(l)));
  assert.ok(order.includes('volume'));
  assert.deepEqual(containerCommand({ argv: ['node', 's.js'], port: 3000, env: { A: '1' } }).slice(0, 6), ['-i', 'HOME=/tmp', 'TMPDIR=/tmp', 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'PORT=3000', 'A=1']);
  assert.equal(DAST_LIMITS.totalMs, 120_000);
});

test('runner: a policy the daemon did not apply stops the run before start, and cleanup still happens', async () => {
  for (const tamper of [
    (j) => { j.HostConfig.NetworkMode = 'bridge'; return j; },
    (j) => { j.HostConfig.Binds = ['C:/Users:/host']; return j; },
    (j) => { j.HostConfig.Mounts[0].ReadOnly = false; return j; },
    (j) => { j.HostConfig.PortBindings = { '3000/tcp': [{ HostPort: '3000' }] }; return j; },
    (j) => { j.HostConfig.CapAdd = ['NET_ADMIN']; return j; },
    (j) => { j.HostConfig.Memory = 0; return j; },
  ]) {
    const d = fakeDocker({ tamper });
    await assert.rejects(runner(d).run({ repoDir: repo(), ...RUN }), (e) => e.code === 'dast_policy_mismatch' && e.dastAudit.codeMayHaveRun === false && e.dastAudit.cleanup.confirmed === true);
    assert.ok(!d.log.some(l => l.startsWith('start ')), 'never started');
    assert.equal(d.containers.size, 0); assert.equal(d.volumes.size, 0);
  }
  const shape = { name: 'n', image: IMG, volume: 'v', cmd: ['x'], running: true };
  assert.throws(() => verifyDastContainer({}, shape), /isolation policy/);
  assert.ok(appCreateArgs({ name: 'n', label: 'l', image: IMG, volume: 'v', cmd: ['x'] }).includes('--network'));
});

test('runner: cleanup runs when the copy fails, when the app exits at once, and when Docker is unavailable nothing is created', async () => {
  let d = fakeDocker({ failOn: (a) => a[0] === 'cp' });
  await assert.rejects(runner(d).run({ repoDir: repo(), ...RUN }), (e) => e.code === 'dast_copy_failed' && e.dastAudit.cleanup.confirmed);
  assert.equal(d.containers.size, 0); assert.equal(d.volumes.size, 0);
  d = fakeDocker({ exitOnStart: true });
  const out = await runner(d).run({ repoDir: repo(), ...RUN });
  assert.equal(out.termination, 'app-exited'); assert.equal(out.cleanup.confirmed, true); assert.equal(d.containers.size, 0);
  d = fakeDocker({ infoFails: true });
  const r = runner(d);
  assert.equal((await r.health()).available, false);
  await assert.rejects(r.run({ repoDir: repo(), ...RUN }), (e) => e.code === 'dast_unavailable' && e.dastAudit.cleanup.notCreated === true);
  assert.ok(!d.log.some(l => /^(volume create|create|start)/.test(l)), 'nothing was created');
  const noImage = createDastDockerRunner({ image: 'node:22', execFileImpl: d.execFileImpl, spawnImpl: d.spawnImpl });
  assert.match((await noImage.health()).reason, /immutable sha256/);
});

test('runner: cleanup that cannot be confirmed quarantines the runner until an operator restarts it', async () => {
  const d = fakeDocker({ stickyVolume: true });
  const r = runner(d);
  const out = await r.run({ repoDir: repo(), ...RUN });
  assert.equal(out.cleanup.confirmed, false);
  assert.ok(out.cleanup.left.some(x => x.startsWith('volume:')));
  const h = await r.health();
  assert.equal(h.available, false); assert.match(h.reason, /cleanup of an earlier dynamic run is unconfirmed/);
});

test('fixture hash covers the section as written and the fixture bytes', () => {
  const root = seed({ 'f.sql': 'a' });
  const a = fixtureHashOf(root, { start: 'node s.js', port: 3000 }, ['f.sql']);
  assert.equal(a, fixtureHashOf(root, { port: 3000, start: 'node s.js' }, ['f.sql']), 'key order does not matter');
  assert.notEqual(a, fixtureHashOf(root, { start: 'node s.js', port: 3001 }, ['f.sql']));
  assert.equal(entryKey({ file: 'a.js', line: 3, method: 'GET', path: '/x' }), 'a.js:3:GET:/x');
});
