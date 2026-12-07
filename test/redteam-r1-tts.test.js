// Red-team R1 (2026-12-07, F:\Claude-Work\chandra-gauntlet\r2-client-7-redteam\poc-1-sapi-tts-psinject.mjs): sapiSpeak
// put the text inside a PowerShell '...' literal and escaped only ASCII ', so a U+2019 quote ran code. The script is
// now constant and the text travels as data. Each payload below tries to write a marker file; none may appear.
// Also R8: the verifier refuses Python when the Docker sandbox is unavailable (poc-2-verifier-escape.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../server/config.js';
import { runPowerShell } from '../server/safe-exec.js';
import { sapiSpeak } from '../server/media/tts-engine.js';
import { executeCode } from '../server/intelligence/verifier-loop.js';

const WIN = process.platform === 'win32';
const DIR = join(DATA_DIR, 'redteam-r1');
mkdirSync(DIR, { recursive: true });
const M = n => join(DIR, `marker-${n}.txt`).replace(/\\/g, '/');
const Q = '\u2019';
const write = (q, n) => `[IO.File]::WriteAllText(${q}${M(n)}${q}, ${q}code ran${q})`;
const PAYLOADS = [
  ['u2019', `hello${Q}); ${write(Q, 'u2019')}; #`],
  ['u2018', `hello\u2018); ${write('\u2018', 'u2018')}; #`],
  ['u201b', `hello\u201b); ${write('\u201b', 'u201b')}; #`],
  ['ascii', `hello'); ${write("'", 'ascii')}; #`],
  ['subexpr', `$(${write("'", 'subexpr')})`],
  ['dq-subexpr', `"$(${write("'", 'dq-subexpr')})"`],
  ['semicolon', `x; ${write("'", 'semicolon')}`],
  ['backtick', `x\`'); ${write("'", 'backtick')}; #`],
  ['newline', `x')\n${write("'", 'newline')}\n#`],
];

test('R1: no payload in the text or the voice ever runs as PowerShell', { skip: !WIN && 'Windows SAPI only' }, async () => {
  for (const [name, text] of PAYLOADS) {
    try { await sapiSpeak(text, {}); } catch { /* a failed synthesis is fine; running code is not */ }
    assert.equal(existsSync(M(name)), false, `text payload ${name} ran code`);
  }
  try { await sapiSpeak('hi', { voice: `x${Q}); ${write(Q, 'voice')}; #` }); } catch { /* unknown voice */ }
  assert.equal(existsSync(M('voice')), false, 'voice payload ran code');
  assert.deepEqual(readdirSync(DIR), []);
  rmSync(DIR, { recursive: true, force: true });
});

test('R1: ordinary text with quotes and $ still speaks', { skip: !WIN && 'Windows SAPI only' }, async () => {
  let r;
  try { r = await sapiSpeak(`It${Q}s $5 – "fine"; really \`ok\``, { rate: 'NaN' }); }
  catch (e) { if (/System\.Speech|SpeechSynthesizer|not recognized|ENOENT/i.test(e.stderr || e.message)) return; throw e; }
  assert.ok(r.size > 44, 'a WAV with samples was written');
  assert.equal(r.engine, 'sapi');
});

test('R1: runPowerShell hands values over intact as data', { skip: !WIN && 'Windows PowerShell only' }, async () => {
  const value = `héllo ${Q}\u2018 '$(whoami)' ; \`n & | 雪 🧠`;
  const { stdout } = await runPowerShell('[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$in.v)))', { v: value });
  assert.equal(Buffer.from(stdout.trim(), 'base64').toString('utf8'), value);
});

test('R1: no PowerShell script in server/ is built from a variable any more', async () => {
  const files = ['server/media/tts-engine.js', 'server/media/stt-engine.js'];
  for (const f of files) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /'-Command',\s*script/, f);
    assert.doesNotMatch(src, /WhisperModel\("\$\{/, f);
  }
});

test('R8: Python is refused when the Docker sandbox is unavailable, and never runs on the host', async () => {
  const marker = join(DATA_DIR, 'redteam-r8-marker.txt');
  const code = `open(${JSON.stringify(marker)}, 'w').write('ran on host')\nprint('ALL PASS')`;
  const none = await executeCode(code, 'python', { codeExecutor: null });
  assert.equal(none.executed, false);
  assert.match(none.stderr, /sandbox unavailable/);
  const down = await executeCode(code, 'python', { codeExecutor: { kind: 'docker', run: async () => { throw new Error('must not run'); }, health: async () => ({ available: false, reasonCode: 'docker_down' }) } });
  assert.equal(down.executed, false);
  assert.match(down.stderr, /docker_down/);
  const viaDefault = await executeCode(code, 'py');   // whatever this machine's sandbox config is: never the host
  assert.ok(viaDefault.executed === false || viaDefault.sandboxed === true, JSON.stringify(viaDefault).slice(0, 300));
  assert.equal(existsSync(marker), false, 'Python ran on the host');
  // a verified sandbox receipt is passed through
  const ok = await executeCode('print("ALL PASS")', 'python', { codeExecutor: { kind: 'docker', health: async () => ({ available: true }),
    run: async () => ({ ok: true, exitCode: 0, stdout: 'ALL PASS\n', stderr: '', sandboxed: true, engine: 'docker', network: false, hostMounts: false }) } });
  assert.equal(ok.executed, true);
  assert.equal(ok.stdout.trim(), 'ALL PASS');
});
