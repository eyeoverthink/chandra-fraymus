#!/usr/bin/env node
// Serving spike (throwaway, Model Forge plan 1 task 8): which way can fraymus-home serve a LoRA-trained gpt-oss-20b?
//
//   node scripts/forge/spike-serve.mjs --dir <folder with forge-spike.ipynb's outputs> [--host user@ip] [--post] [--dry-run]
//                                      [--keep-remote] [--stock <Modelfile>]
//
// Routes, in order, each cleaned up before the next:
//   1. ollama create forge-spike-route1 FROM the merged MXFP4 GGUF
//   2. ollama create forge-spike-route2 FROM gpt-oss:20b + ADAPTER <GGUF-LoRA> (newer Ollama may refuse: the error is recorded)
//   3. llama-server -m <gpt-oss:20b's own GGUF blob> --lora <GGUF-LoRA>, if llama-server is on fraymus-home
// Every Modelfile is `ollama show gpt-oss:20b --modelfile` with only FROM / ADAPTER changed (Harmony template, stop <|return|>).
// Each route asks `ping` (pass needs FORGE-SPIKE-OK in the final channel), then a two-turn chat whose turn 2 must still
// answer in the final channel. VRAM (nvidia-smi) and tokens/s (eval_count / eval_duration) are recorded per route.
// Writes F:/Claude-Work/model-forge/spike/<stamp>/spike.json. --post adds one step:'spike' receipt per route that ran, plus
// one for the Colab training run (subject 'train', the PEFT adapter's sha256, host colab-<gpu slug>, manifest.train.wallSeconds).
// What it copies to fraymus-home goes into D:\Models\forge-spike\<this run's stamp>\ and that folder is removed at the end
// (after spike.json has the llama-server log tail); --keep-remote keeps it.
// --dry-run prints the Modelfiles and commands it would run and touches nothing (no ssh, no scp, no files written).
// The GPU lock D:\Models\fraymus\gpu.lock is held for the routes with GpuFileLock's contract (scripts/worker/chandra_worker.py):
// stale after 900 s, so it is renewed every 30 s by a timer; every remote call is async, so no call blocks the renewal.
// Env: CHANDRA_HOME_SSH, CHANDRA_HOME_OLLAMA, CHANDRA_HOME_LLAMA_SERVER (remote path of llama-server.exe),
//      CHANDRA_SPIKE_LLAMA_ARGS (extra llama-server args, space separated, e.g. "--n-cpu-moe 8").
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { join, relative } from 'node:path';
import {
  MARKER, LOCK_RENEW_MS, LOCK_STALE_MS, buildModelfile, finalChannel, findOutputs, hasMarker, parseVramMiB, stockFrom, tokenCounts,
  tokensPerSecond, renewDue, remoteSpikeDir, assertOwnRemoteDir, colabTrainReceipt,
} from './spike-lib.mjs';

const argv = process.argv.slice(2);
const opt = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const dry = argv.includes('--dry-run'), post = argv.includes('--post'), keepRemote = argv.includes('--keep-remote');
const dir = opt('--dir');
const HOST = opt('--host') || process.env.CHANDRA_HOME_SSH || 'eyeov@100.99.98.101';
const OLLAMA = process.env.CHANDRA_HOME_OLLAMA || 'http://100.99.98.101:11434';
const BASE = 'gpt-oss:20b';
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const remoteDir = remoteSpikeDir(stamp); // the one folder this run creates on fraymus-home
const OUT = `F:/Claude-Work/model-forge/spike/${stamp}`;
const GPU_LOCK = 'D:\\Models\\fraymus\\gpu.lock';
const HOLDER = `forge spike-serve ${stamp}`;
const LLAMA_PORT = 18080;
const TURN2 = 'Good. One more time: ping';
const say = (...a) => console.log(...a);
const would = cmd => say(`[dry-run] would run on ${HOST}: ${cmd}`);
const die = (m, code = 2) => { console.error(m); process.exit(code); };

if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) die('give --dir <folder with the notebook outputs>');

// ---- remote helpers (after scripts/colab/import-adapter.mjs's ssh / encoded PowerShell / scp, made async so the
// lock-renewal timer keeps running while a long call is out) ----
const run = (cmd, args, { inherit = false } = {}) => new Promise(resolve => {
  const child = spawn(cmd, args, { stdio: inherit ? ['ignore', 'inherit', 'inherit'] : ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout?.on('data', d => { stdout += d; });
  child.stderr?.on('data', d => { stderr += d; });
  child.on('error', e => resolve({ status: -1, stdout, stderr: stderr + e.message }));
  child.on('close', status => resolve({ status, stdout, stderr }));
});
const sshRaw = cmd => run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', HOST, cmd]);
const ssh = async cmd => {
  const r = await sshRaw(cmd);
  if (r.status !== 0) throw new Error(`ssh failed (${r.status}): ${cmd.slice(0, 80)}\n${r.stderr}`);
  return r.stdout;
};
const encoded = script => `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(`$ErrorActionPreference = 'Stop'\n${script}`, 'utf16le').toString('base64')}`;
const ps = script => ssh(encoded(script));
const STAGE = `${OUT}/staging`;
const upload = async (name, text, remotePath) => {
  mkdirSync(STAGE, { recursive: true });
  const local = join(STAGE, name);
  writeFileSync(local, text);
  const r = await run('scp', ['-o', 'BatchMode=yes', local, `${HOST}:${remotePath.replace(/\\/g, '/')}`]);
  if (r.status !== 0) throw new Error(`scp of ${name} failed: ${r.stderr}`);
};
const fileSha = f => new Promise((ok, no) => { const h = createHash('sha256'); createReadStream(f).on('data', d => h.update(d)).on('end', () => ok(h.digest('hex'))).on('error', no); });

// ---- removing what this run created on fraymus-home: only remoteSpikeDir(stamp), checked again right before ----
let remoteCreated = false;
const removeScript = () => `Remove-Item -Recurse -Force -LiteralPath '${assertOwnRemoteDir(remoteDir, stamp)}'`;
async function removeRemote() {
  if (dry) { say(keepRemote ? `[dry-run] --keep-remote: would leave ${remoteDir} on fraymus-home` : `[dry-run] would run on ${HOST}: ${removeScript()}`); return null; }
  if (!remoteCreated) return null;
  if (keepRemote) { say(`--keep-remote: ${remoteDir} stays on fraymus-home`); return false; }
  try { await ps(`if (Test-Path -LiteralPath '${remoteDir}') { ${removeScript()} }`); say(`removed ${remoteDir} on fraymus-home`); return true; }
  catch (e) { say(`could not remove ${remoteDir}: ${e.message}`); return false; }
}
const fail = async (m, code) => { await removeRemote(); die(m, code); };

// ---- the downloaded outputs ----
const walk = d => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]);
const names = walk(dir).map(f => relative(dir, f).replace(/\\/g, '/'));
const out = findOutputs(names);
say(`host ${HOST}; ollama ${OLLAMA}; remote folder ${remoteDir}${keepRemote ? ' (kept)' : ' (removed at the end)'}${dry ? '; DRY RUN' : ''}`);
say(`outputs in ${dir}: merged ${out.merged ?? 'MISSING'}, lora ${out.lora ?? 'MISSING'}, peft ${out.peft ?? 'missing'}, manifest ${out.manifest ?? 'missing'}`);
const manifest = out.manifest ? JSON.parse(readFileSync(join(dir, out.manifest), 'utf8')) : null;
const expectSha = rel => manifest?.files?.[rel]?.sha256 ?? manifest?.files?.[rel.split('/').pop()]?.sha256 ?? null;
const remoteOf = rel => `${remoteDir}\\${rel.split('/').pop()}`;

// ---- 1. ollama version, stock Modelfile ----
let ollamaVersion = null, stock;
if (dry) {
  would('ollama --version');
  would(`ollama show ${BASE} --modelfile`);
  stock = opt('--stock') ? readFileSync(opt('--stock'), 'utf8')
    : `FROM <gpt-oss:20b blob from ollama show>\nTEMPLATE """<the stock Harmony template from ollama show ${BASE} --modelfile, copied verbatim>"""\nPARAMETER temperature 1\nPARAMETER stop <|return|>\n`;
} else {
  ollamaVersion = (await ssh('ollama --version')).trim();
  say('ollama --version:', ollamaVersion);
  stock = await ssh(`ollama show ${BASE} --modelfile`);
  if (!/^TEMPLATE /m.test(stock)) die(`could not read ${BASE}'s Modelfile (no TEMPLATE)`, 3);
  if (!stock.includes('<|return|>')) say(`warning: ${BASE}'s Modelfile has no <|return|> stop`);
}
const baseBlob = stockFrom(stock);

// ---- 2. hashes and copy ----
const sha = {};
const served = [out.merged, out.lora].filter(Boolean);
if (dry) {
  for (const rel of served) {
    say(`[dry-run] would hash ${rel} locally${expectSha(rel) ? ` and compare with the manifest's ${expectSha(rel).slice(0, 12)}…` : ''}`);
    would(`New-Item -ItemType Directory -Force '${remoteDir}'; scp ${rel} -> ${remoteOf(rel)}; Get-FileHash -Algorithm SHA256 '${remoteOf(rel)}'`);
  }
} else {
  for (const rel of served) {
    sha[rel] = await fileSha(join(dir, rel));
    if (expectSha(rel) && expectSha(rel) !== sha[rel]) die(`${rel}: local sha256 ${sha[rel]} is not the notebook's ${expectSha(rel)}`, 4);
    say(`${rel}: ${(statSync(join(dir, rel)).size / 1e9).toFixed(2)} GB sha256 ${sha[rel]}${expectSha(rel) ? ' (matches the manifest)' : ' (no manifest entry to compare)'}`);
  }
  // route 1's ollama create copies the merged GGUF into Ollama's store, so it counts twice
  const need = served.reduce((a, rel) => a + statSync(join(dir, rel)).size, 0) + (out.merged ? statSync(join(dir, out.merged)).size : 0);
  const free = Number((await ps('(Get-PSDrive D).Free')).trim());
  if (free < need * 1.1) die(`not enough room on fraymus-home D: (${(free / 1e9).toFixed(0)} GB free, about ${(need / 1e9).toFixed(0)} GB needed)`, 4);
  await ps(`New-Item -ItemType Directory -Force '${remoteDir}' | Out-Null`);
  remoteCreated = true;
  for (const rel of served) {
    const t0 = Date.now();
    const cp = await run('scp', ['-o', 'BatchMode=yes', join(dir, rel), `${HOST}:${remoteOf(rel).replace(/\\/g, '/')}`], { inherit: true });
    if (cp.status !== 0) await fail(`scp of ${rel} failed`, 4);
    const there = (await ps(`(Get-FileHash -Algorithm SHA256 -LiteralPath '${remoteOf(rel)}').Hash`)).trim().toLowerCase();
    if (there !== sha[rel]) await fail(`${rel} on fraymus-home has sha256 ${there}, expected ${sha[rel]}`, 4);
    say(`  ${rel} copied in ${((Date.now() - t0) / 1000).toFixed(0)} s, sha256 matches on arrival`);
  }
}

// ---- GPU lock: create exclusively (first line PID, second the holder); renewed every LOCK_RENEW_MS by a timer ----
const lockScript = `$p='${GPU_LOCK}'
if (Test-Path $p) { $age = ((Get-Date) - (Get-Item $p).LastWriteTime).TotalSeconds; if ($age -lt ${LOCK_STALE_MS / 1000}) { 'held: ' + ((Get-Content -Raw $p) -replace '\\s+',' '); exit } else { Remove-Item -Force $p } }
New-Item -ItemType Directory -Force (Split-Path $p) | Out-Null
$fs = [IO.File]::Open($p, 'CreateNew', 'Write'); $b = [Text.Encoding]::UTF8.GetBytes("$PID\`n${HOLDER}\`n"); $fs.Write($b, 0, $b.Length); $fs.Close(); 'taken'`;
const lockState = { lastRenew: null, inflight: null, lost: null, renewals: 0, timer: null };
async function renewNow() {
  if (dry) return;
  if (lockState.inflight) return lockState.inflight;
  lockState.inflight = (async () => {
    try {
      const r = (await ps(`$p='${GPU_LOCK}'; if ((Test-Path $p) -and ((Get-Content -Raw $p) -match '${HOLDER}')) { (Get-Item $p).LastWriteTime = Get-Date; 'renewed' } else { 'not ours' }`)).trim();
      if (r === 'renewed') { lockState.lastRenew = Date.now(); lockState.renewals++; }
      else if (!lockState.lost) { lockState.lost = new Date().toISOString(); say('warning: the GPU lock is no longer ours (removed or taken over)'); }
    } catch (e) { say('lock renewal failed (will retry):', e.message.split('\n')[0]); }
    finally { lockState.inflight = null; }
  })();
  return lockState.inflight;
}
function startRenewer() {
  if (dry) { would(`renew ${GPU_LOCK} every ${LOCK_RENEW_MS / 1000} s (timer ticks every ${LOCK_RENEW_MS / 2000} s; stale to others after ${LOCK_STALE_MS / 1000} s)`); return; }
  lockState.lastRenew = Date.now();
  lockState.timer = setInterval(() => { if (renewDue(lockState.lastRenew, Date.now())) renewNow(); }, LOCK_RENEW_MS / 2);
}
async function releaseLock() {
  if (lockState.timer) clearInterval(lockState.timer);
  if (dry) { would(`remove ${GPU_LOCK} if it still names ${HOLDER}`); return; }
  if (lockState.inflight) await lockState.inflight;
  try { await ps(`$p='${GPU_LOCK}'; if ((Test-Path $p) -and ((Get-Content -Raw $p) -match '${HOLDER}')) { Remove-Item -Force $p }`); }
  catch (e) { say('could not release the GPU lock:', e.message); }
}

const vram = async () => {
  if (dry) { would('nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits'); return null; }
  try { return parseVramMiB(await ssh('nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits')); } catch { return null; }
};

// ---- chat over Ollama's HTTP API (as import-adapter.mjs does) ----
async function ollamaChat(model, messages) {
  try {
    const r = await fetch(`${OLLAMA}/api/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(900_000),
      // gpt-oss cannot turn thinking off; 'low' keeps the analysis short. num_predict leaves room for analysis + final.
      body: JSON.stringify({ model, stream: false, think: 'low', keep_alive: '5m', options: { temperature: 0, num_predict: 1024 }, messages }),
    });
    return await r.json();
  } catch (e) { return { error: e.message }; }
}

// llama-server listens on 127.0.0.1 on fraymus-home only; requests go through ssh + PowerShell.
async function llamaChat(messages) {
  const body = Buffer.from(JSON.stringify({ messages, temperature: 0, max_tokens: 1024, chat_template_kwargs: { reasoning_effort: 'low' } })).toString('base64');
  try {
    const txt = await ps(`$b = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${body}'))
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:${LLAMA_PORT}/v1/chat/completions' -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($b)) -TimeoutSec 900 | ConvertTo-Json -Depth 20 -Compress`);
    return JSON.parse(txt);
  } catch (e) { return { error: e.message }; }
}

// The shared part of every route: ping, then a two-turn chat; pass needs the marker on ping and turn 2 in the final channel.
async function probe(res, chat) {
  const msgs1 = [{ role: 'user', content: 'ping' }];
  const r1 = await chat(msgs1);
  res.vramMiB = await vram();
  const f1 = finalChannel(r1);
  const msgs2 = [...msgs1, { role: 'assistant', content: f1.text || '' }, { role: 'user', content: TURN2 }];
  const r2 = await chat(msgs2);
  const f2 = finalChannel(r2);
  res.ping = { text: f1.text, finalChannel: f1.ok, reason: f1.reason, marker: hasMarker(r1) };
  res.turn2 = { prompt: TURN2, text: f2.text, finalChannel: f2.ok, reason: f2.reason, marker: hasMarker(r2) };
  res.tokensPerSecond = tokensPerSecond([r1, r2]);
  Object.assign(res, tokenCounts([r1, r2]));
  res.pass = res.ping.marker && f2.ok;
  if (!res.pass && !res.error) res.error = [!res.ping.marker && `ping did not answer ${MARKER} (${f1.reason ?? `said: ${f1.text.slice(0, 80)}`})`, !f2.ok && `turn 2: ${f2.reason}`].filter(Boolean).join('; ');
}

async function ollamaRoute(n, modelfile, servedRel) {
  const name = `forge-spike-route${n}`, remoteMf = `${remoteDir}\\Modelfile.route${n}`;
  const res = { route: n, kind: 'ollama', model: name, served: servedRel, artifactSha256: sha[servedRel] ?? expectSha(servedRel), pass: false, error: null };
  say(`\n=== route ${n}: ${name} ===\nModelfile (${remoteMf}):\n${modelfile}`);
  if (dry) {
    would(`scp Modelfile.route${n} -> ${remoteMf}`);
    would(`ollama create ${name} -f "${remoteMf}"`);
    say(`[dry-run] would POST ${OLLAMA}/api/chat {model:${name}, messages:[ping]} then [ping, <reply>, "${TURN2}"]`);
    await vram();
    would(`renew the GPU lock, then ollama stop ${name}; ollama rm ${name}`);
    return { ...res, dryRun: true };
  }
  const t0 = Date.now();
  try {
    await upload(`Modelfile.route${n}`, modelfile, remoteMf);
    const c = await sshRaw(`ollama create ${name} -f "${remoteMf}"`);
    if (c.status !== 0) { res.error = `ollama create refused (${c.status}): ${`${c.stdout}\n${c.stderr}`.trim().split(/\r?\n/).slice(-4).join(' | ')}`; return res; }
    await probe(res, msgs => ollamaChat(name, msgs));
  } catch (e) { res.error = e.message; }
  finally {
    res.wallSeconds = (Date.now() - t0) / 1000;
    await renewNow();
    await sshRaw(`ollama stop ${name}`);
    res.removed = (await sshRaw(`ollama rm ${name}`)).status === 0;
  }
  return res;
}

async function llamaRoute(n, loraRel) {
  const res = { route: n, kind: 'llama-server', served: loraRel, artifactSha256: sha[loraRel] ?? expectSha(loraRel), pass: false, error: null };
  const extra = (process.env.CHANDRA_SPIKE_LLAMA_ARGS || '').split(/\s+/).filter(Boolean);
  const lora = remoteOf(loraRel), log = `${remoteDir}\\llama-server.log`;
  say(`\n=== route ${n}: llama-server --lora ===`);
  let exe = process.env.CHANDRA_HOME_LLAMA_SERVER || null;
  if (dry) would(exe ? `Test-Path '${exe}'` : 'where llama-server');
  else if (!exe) { const w = await sshRaw('where llama-server'); exe = w.status === 0 ? w.stdout.trim().split(/\r?\n/)[0] : null; }
  else if ((await ps(`Test-Path '${exe}'`)).trim() !== 'True') exe = null;
  if (!dry && !exe) { say('llama-server not found on fraymus-home: route skipped'); return { ...res, skipped: true, error: 'llama-server not found on fraymus-home' }; }
  if (!baseBlob) return { ...res, skipped: true, error: `no FROM in ${BASE}'s Modelfile to use as the base GGUF` };
  // -ngl 99 offloads every layer that fits; on 12 GB add e.g. CHANDRA_SPIKE_LLAMA_ARGS="--n-cpu-moe 8" if it runs out of memory.
  const args = ['-m', baseBlob, '--lora', lora, '--jinja', '-ngl', '99', '-c', '4096', '--host', '127.0.0.1', '--port', String(LLAMA_PORT), ...extra];
  const cmdLine = `"${exe ?? 'llama-server'}" ${args.map(a => (/\s/.test(a) ? `"${a}"` : a)).join(' ')}`;
  // cmd /c "<whole line>": cmd strips the outer pair of quotes and runs the rest, inner quotes intact
  const create = `cmd.exe /c "${cmdLine} > "${log}" 2>&1"`;
  say(`command: ${cmdLine}`);
  if (dry) {
    would(`Win32_Process.Create: ${create}   (outside the ssh session's job, so it outlives this call)`);
    would(`poll http://127.0.0.1:${LLAMA_PORT}/health until ok (5 min)`);
    say(`[dry-run] would POST http://127.0.0.1:${LLAMA_PORT}/v1/chat/completions [ping] then [ping, <reply>, "${TURN2}"] via ssh`);
    await vram();
    would(`renew the GPU lock, then taskkill /PID <pid> /T /F; copy the last 40 lines of ${log} into spike.json`);
    return { ...res, dryRun: true };
  }
  const t0 = Date.now();
  let pid = null;
  try {
    pid = (await ps(`(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${create.replace(/'/g, "''")}' }).ProcessId`)).trim();
    res.pid = pid;
    const health = (await ps(`$t = (Get-Date).AddMinutes(5); do { try { $h = Invoke-RestMethod -TimeoutSec 5 'http://127.0.0.1:${LLAMA_PORT}/health'; if ($h.status -eq 'ok') { 'ok'; exit } } catch {}; Start-Sleep 3 } while ((Get-Date) -lt $t); 'timeout'`)).trim();
    if (!health.startsWith('ok')) { res.error = 'llama-server did not come up in 5 min (see logTail)'; return res; }
    await probe(res, llamaChat);
  } catch (e) { res.error = e.message; }
  finally {
    res.wallSeconds = (Date.now() - t0) / 1000;
    await renewNow();
    if (pid) res.removed = (await sshRaw(`taskkill /PID ${pid} /T /F`)).status === 0;
    // the log lives in the remote folder, which is removed at the end: keep its tail in spike.json
    try { res.logTail = (await ps(`if (Test-Path -LiteralPath '${log}') { Get-Content -Tail 40 -LiteralPath '${log}' }`)).split(/\r?\n/).filter(Boolean); }
    catch (e) { res.logTail = [`could not read ${log}: ${e.message.split('\n')[0]}`]; }
  }
  return res;
}

// ---- 3. the routes ----
if (dry) would(`take ${GPU_LOCK} (CreateNew; refuse if held and younger than ${LOCK_STALE_MS / 1000} s)`);
else {
  const lock = (await ps(lockScript)).trim();
  if (lock !== 'taken') await fail(`the GPU lock is ${lock} — try again when the card is free`, 5);
}
startRenewer();
const results = [];
try {
  if (out.merged) results.push(await ollamaRoute(1, buildModelfile(stock, { from: remoteOf(out.merged) }), out.merged));
  else results.push({ route: 1, skipped: true, pass: false, error: 'no forge-spike-merged-mxfp4.gguf in --dir' });
  if (out.lora) results.push(await ollamaRoute(2, buildModelfile(stock, { from: BASE, adapter: remoteOf(out.lora) }), out.lora));
  else results.push({ route: 2, skipped: true, pass: false, error: 'no forge-spike-lora.gguf in --dir' });
  if (out.lora) results.push(await llamaRoute(3, out.lora));
  else results.push({ route: 3, skipped: true, pass: false, error: 'no forge-spike-lora.gguf in --dir' });
} finally { await releaseLock(); }

// ---- 4. record, remove the remote folder, summarise ----
const first = results.find(r => r.pass);
const report = {
  stamp, host: HOST, hardware: 'rtx5070-12g', ollamaVersion, base: BASE, baseBlob, dir, remoteDir,
  manifest: manifest ? { files: manifest.files ?? null, versions: manifest.versions ?? null } : null,
  gpuLock: { path: GPU_LOCK, holder: HOLDER, renewEverySeconds: LOCK_RENEW_MS / 1000, renewals: lockState.renewals, lost: lockState.lost },
  results, firstPassingRoute: first?.route ?? null, remoteRemoved: null, dryRun: dry,
};
say('\n=== summary ===');
for (const r of results) {
  say(`route ${r.route}${r.kind ? ` (${r.kind})` : ''}: ${r.dryRun ? 'dry run' : r.skipped ? 'SKIPPED' : r.pass ? 'PASS' : 'FAIL'}`
    + (r.tokensPerSecond != null ? `, ${r.tokensPerSecond.toFixed(1)} tok/s` : '') + (r.vramMiB != null ? `, ${r.vramMiB} MiB VRAM` : '')
    + (r.wallSeconds != null ? `, ${r.wallSeconds.toFixed(0)} s` : '') + (r.error ? ` — ${r.error}` : ''));
}
if (dry) {
  say(`\n[dry-run] would write ${OUT}/spike.json${post ? ' and POST one step:\'spike\' receipt per route' : ''}`);
  if (post) { const t = colabTrainReceipt(manifest); say(t.body ? `[dry-run] would POST the Colab training receipt ${JSON.stringify(t.body)}` : `[dry-run] warning: no Colab training receipt (${t.skip})`); }
  await removeRemote();
  say('[dry-run] nothing was touched.');
  process.exit(0);
}
say(first ? `first passing route: ${first.route}${first.tokensPerSecond != null && first.tokensPerSecond < 5 ? ' (but under 5 tokens/s: tell Vaughn before plan 2)' : ''}` : 'no route passed: tell Vaughn before plan 2');
mkdirSync(OUT, { recursive: true });
const writeReport = () => writeFileSync(`${OUT}/spike.json`, JSON.stringify(report, null, 2) + '\n');
writeReport(); // everything needed (log tail included) is captured before the remote folder goes
report.remoteRemoved = await removeRemote();
writeReport();
say(`wrote ${OUT}/spike.json`);

if (post) {
  const { postForgeReceipt } = await import('./forge-client.mjs');
  for (const r of results.filter(x => !x.skipped && x.wallSeconds != null)) {
    const body = { step: 'spike', subject: `route-${r.route}`, artifactSha256: r.artifactSha256 ?? null,
      timing: { host: 'fraymus-home', hardware: 'rtx5070-12g', wallSeconds: r.wallSeconds, tokensIn: r.tokensIn ?? null, tokensOut: r.tokensOut ?? null },
      detail: { pass: r.pass, vramMiB: r.vramMiB ?? null, tokensPerSecond: r.tokensPerSecond ?? null, error: r.error ?? null } };
    try { const got = await postForgeReceipt(body); say(`receipt route-${r.route}: ${got.receiptId ?? got.id ?? JSON.stringify(got).slice(0, 80)}`); }
    catch (e) { console.error(`receipt route-${r.route} failed: ${e.message}`); process.exitCode = 7; }
  }
  // plan task 8 step 3: the Colab training run gets its own receipt (host colab-<gpu slug>)
  const train = colabTrainReceipt(manifest);
  if (!train.body) say(`warning: Colab training receipt skipped: ${train.skip}`);
  else {
    try { const got = await postForgeReceipt(train.body); say(`receipt train (${train.body.timing.host}): ${got.id ?? JSON.stringify(got).slice(0, 80)}`); }
    catch (e) { console.error(`receipt train failed: ${e.message}`); process.exitCode = 7; }
  }
}
