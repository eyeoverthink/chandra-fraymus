#!/usr/bin/env node
// Serving spike (throwaway, Model Forge plan 1 task 8): which way can fraymus-home serve a LoRA-trained gpt-oss-20b?
//
//   node scripts/forge/spike-serve.mjs --dir <folder with forge-spike.ipynb's outputs> [--host user@ip] [--post] [--dry-run] [--stock <Modelfile>]
//
// Routes, in order, each cleaned up before the next:
//   1. ollama create forge-spike-route1 FROM the merged MXFP4 GGUF
//   2. ollama create forge-spike-route2 FROM gpt-oss:20b + ADAPTER <GGUF-LoRA> (newer Ollama may refuse: the error is recorded)
//   3. llama-server -m <gpt-oss:20b's own GGUF blob> --lora <GGUF-LoRA>, if llama-server is on fraymus-home
// Every Modelfile is `ollama show gpt-oss:20b --modelfile` with only FROM / ADAPTER changed (Harmony template, stop <|return|>).
// Each route asks `ping` (pass needs FORGE-SPIKE-OK in the final channel), then a two-turn chat whose turn 2 must still
// answer in the final channel. VRAM (nvidia-smi) and tokens/s (eval_count / eval_duration) are recorded per route.
// Writes F:/Claude-Work/model-forge/spike/<stamp>/spike.json. --post adds one step:'spike' receipt per route that ran.
// --dry-run prints the Modelfiles and commands it would run and touches nothing (no ssh, no scp, no files written).
// The GPU lock D:\Models\fraymus\gpu.lock is taken for the routes (same contract as scripts/worker/chandra_worker.py).
// Env: CHANDRA_HOME_SSH, CHANDRA_HOME_OLLAMA, CHANDRA_HOME_LLAMA_SERVER (remote path of llama-server.exe),
//      CHANDRA_SPIKE_LLAMA_ARGS (extra llama-server args, space separated, e.g. "--n-cpu-moe 8").
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { join, relative } from 'node:path';
import { MARKER, buildModelfile, finalChannel, findOutputs, hasMarker, parseVramMiB, stockFrom, tokenCounts, tokensPerSecond } from './spike-lib.mjs';

const argv = process.argv.slice(2);
const opt = (n, d = null) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const dry = argv.includes('--dry-run'), post = argv.includes('--post');
const dir = opt('--dir');
const HOST = opt('--host') || process.env.CHANDRA_HOME_SSH || 'eyeov@100.99.98.101';
const OLLAMA = process.env.CHANDRA_HOME_OLLAMA || 'http://100.99.98.101:11434';
const BASE = 'gpt-oss:20b';
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
// one folder per day, so a rerun finds the big GGUFs already copied (checked by sha256) and does not copy them again
const remoteDir = `D:\\Models\\forge-spike\\${stamp.slice(0, 10)}`;
const OUT = `F:/Claude-Work/model-forge/spike/${stamp}`;
const GPU_LOCK = 'D:\\Models\\fraymus\\gpu.lock';
const HOLDER = `forge spike-serve ${stamp}`;
const LLAMA_PORT = 18080;
const TURN2 = 'Good. One more time: ping';
const die = (m, code = 2) => { console.error(m); process.exit(code); };

if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) die('give --dir <folder with the notebook outputs>');

// ---- ssh helpers (copied from scripts/colab/import-adapter.mjs; that file runs on import) ----
const sshRaw = cmd => spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', HOST, cmd], { encoding: 'utf8', maxBuffer: 1 << 26 });
const ssh = cmd => {
  const r = sshRaw(cmd);
  if (r.status !== 0) throw new Error(`ssh failed (${r.status}): ${cmd.slice(0, 80)}\n${r.stderr || r.error?.message || ''}`);
  return r.stdout;
};
const encoded = script => `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(`$ErrorActionPreference = 'Stop'\n${script}`, 'utf16le').toString('base64')}`;
const ps = script => ssh(encoded(script));
const STAGE = `${OUT}/staging`;
const upload = (name, text, remotePath) => {
  mkdirSync(STAGE, { recursive: true });
  const local = join(STAGE, name);
  writeFileSync(local, text);
  const r = spawnSync('scp', ['-o', 'BatchMode=yes', local, `${HOST}:${remotePath.replace(/\\/g, '/')}`], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`scp of ${name} failed: ${r.stderr}`);
};
const fileSha = f => new Promise((ok, no) => { const h = createHash('sha256'); createReadStream(f).on('data', d => h.update(d)).on('end', () => ok(h.digest('hex'))).on('error', no); });
const say = (...a) => console.log(...a);
const would = cmd => say(`[dry-run] would run on ${HOST}: ${cmd}`);

// ---- the downloaded outputs ----
const walk = d => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]);
const names = walk(dir).map(f => relative(dir, f).replace(/\\/g, '/'));
const out = findOutputs(names);
say(`host ${HOST}; ollama ${OLLAMA}; remote folder ${remoteDir}${dry ? '; DRY RUN' : ''}`);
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
  ollamaVersion = ssh('ollama --version').trim();
  say('ollama --version:', ollamaVersion);
  stock = ssh(`ollama show ${BASE} --modelfile`);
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
  ps(`New-Item -ItemType Directory -Force '${remoteDir}' | Out-Null`);
  // route 1's ollama create copies the merged GGUF into Ollama's store, so it counts twice
  const need = served.reduce((a, rel) => a + statSync(join(dir, rel)).size, 0) + (out.merged ? statSync(join(dir, out.merged)).size : 0);
  const free = Number(ps('(Get-PSDrive D).Free').trim());
  if (free < need * 1.1) die(`not enough room on fraymus-home D: (${(free / 1e9).toFixed(0)} GB free, about ${(need / 1e9).toFixed(0)} GB needed)`, 4);
  for (const rel of served) {
    const local = join(dir, rel), size = statSync(local).size;
    sha[rel] = await fileSha(local);
    if (expectSha(rel) && expectSha(rel) !== sha[rel]) die(`${rel}: local sha256 ${sha[rel]} is not the notebook's ${expectSha(rel)}`, 4);
    say(`${rel}: ${(size / 1e9).toFixed(2)} GB sha256 ${sha[rel]}${expectSha(rel) ? ' (matches the manifest)' : ' (no manifest entry to compare)'}`);
    const remoteHash = () => ps(`$f='${remoteOf(rel)}'; if ((Test-Path $f) -and (Get-Item $f).Length -eq ${size}) { (Get-FileHash -Algorithm SHA256 $f).Hash } else { 'none' }`).trim().toLowerCase();
    if (remoteHash() === sha[rel]) { say('  already on fraymus-home with the right sha256: not copied again'); continue; }
    const t0 = Date.now();
    const cp = spawnSync('scp', ['-o', 'BatchMode=yes', local, `${HOST}:${remoteOf(rel).replace(/\\/g, '/')}`], { stdio: 'inherit' });
    if (cp.status !== 0) die(`scp of ${rel} failed`, 4);
    const there = remoteHash();
    if (there !== sha[rel]) die(`${rel} on fraymus-home has sha256 ${there}, expected ${sha[rel]}`, 4);
    say(`  copied in ${((Date.now() - t0) / 1000).toFixed(0)} s, sha256 matches on arrival`);
  }
}

// ---- GPU lock (create exclusively, first line PID, second the holder; stale after 15 min, renewed per step) ----
const lockScript = `$p='${GPU_LOCK}'
if (Test-Path $p) { $age = ((Get-Date) - (Get-Item $p).LastWriteTime).TotalSeconds; if ($age -lt 900) { 'held: ' + ((Get-Content -Raw $p) -replace '\\s+',' '); exit } else { Remove-Item -Force $p } }
New-Item -ItemType Directory -Force (Split-Path $p) | Out-Null
$fs = [IO.File]::Open($p, 'CreateNew', 'Write'); $b = [Text.Encoding]::UTF8.GetBytes("$PID\`n${HOLDER}\`n"); $fs.Write($b, 0, $b.Length); $fs.Close(); 'taken'`;
const renewLock = () => { if (!dry) ps(`$p='${GPU_LOCK}'; if ((Test-Path $p) -and ((Get-Content -Raw $p) -match '${HOLDER}')) { (Get-Item $p).LastWriteTime = Get-Date }`); };
const releaseLock = () => { if (!dry) try { ps(`$p='${GPU_LOCK}'; if ((Test-Path $p) -and ((Get-Content -Raw $p) -match '${HOLDER}')) { Remove-Item -Force $p }`); } catch (e) { say('could not release the GPU lock:', e.message); } };

const vram = () => {
  if (dry) { would('nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits'); return null; }
  try { return parseVramMiB(ssh('nvidia-smi --query-gpu=memory.used --format=csv,noheader,nounits')); } catch { return null; }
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
function llamaChat(messages) {
  const body = Buffer.from(JSON.stringify({ messages, temperature: 0, max_tokens: 1024, chat_template_kwargs: { reasoning_effort: 'low' } })).toString('base64');
  try {
    const txt = ps(`$b = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${body}'))
Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:${LLAMA_PORT}/v1/chat/completions' -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($b)) -TimeoutSec 900 | ConvertTo-Json -Depth 20 -Compress`);
    return JSON.parse(txt);
  } catch (e) { return { error: e.message }; }
}

// The shared part of every route: ping, then a two-turn chat; pass needs the marker on ping and turn 2 in the final channel.
async function probe(res, chat) {
  const msgs1 = [{ role: 'user', content: 'ping' }];
  const r1 = await chat(msgs1);
  res.vramMiB = vram();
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
    vram();
    would(`ollama stop ${name}; ollama rm ${name}`);
    return { ...res, dryRun: true };
  }
  const t0 = Date.now();
  try {
    renewLock();
    upload(`Modelfile.route${n}`, modelfile, remoteMf);
    const c = sshRaw(`ollama create ${name} -f "${remoteMf}"`);
    if (c.status !== 0) { res.error = `ollama create refused (${c.status}): ${`${c.stdout}\n${c.stderr}`.trim().split(/\r?\n/).slice(-4).join(' | ')}`; return res; }
    renewLock();
    await probe(res, msgs => ollamaChat(name, msgs));
  } catch (e) { res.error = e.message; }
  finally {
    res.wallSeconds = (Date.now() - t0) / 1000;
    sshRaw(`ollama stop ${name}`);
    const rm = sshRaw(`ollama rm ${name}`);
    res.removed = rm.status === 0;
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
  else if (!exe) { const w = sshRaw('where llama-server'); exe = w.status === 0 ? w.stdout.trim().split(/\r?\n/)[0] : null; }
  else if (ps(`Test-Path '${exe}'`).trim() !== 'True') exe = null;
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
    vram();
    would('taskkill /PID <pid> /T /F');
    return { ...res, dryRun: true };
  }
  const t0 = Date.now();
  let pid = null;
  try {
    renewLock();
    pid = ps(`(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${create.replace(/'/g, "''")}' }).ProcessId`).trim();
    res.pid = pid;
    const health = ps(`$t = (Get-Date).AddMinutes(5); do { try { $h = Invoke-RestMethod -TimeoutSec 5 'http://127.0.0.1:${LLAMA_PORT}/health'; if ($h.status -eq 'ok') { 'ok'; exit } } catch {}; Start-Sleep 3 } while ((Get-Date) -lt $t); 'timeout'; if (Test-Path '${log}') { Get-Content -Tail 15 '${log}' }`).trim();
    if (!health.startsWith('ok')) { res.error = `llama-server did not come up: ${health.split(/\r?\n/).slice(-6).join(' | ')}`; return res; }
    renewLock();
    await probe(res, llamaChat);
  } catch (e) { res.error = e.message; }
  finally {
    res.wallSeconds = (Date.now() - t0) / 1000;
    if (pid) res.removed = sshRaw(`taskkill /PID ${pid} /T /F`).status === 0;
  }
  return res;
}

// ---- 3. the routes ----
let lock = 'not taken (dry run)';
if (dry) would(`take ${GPU_LOCK} (CreateNew; refuse if held and younger than 15 min)`);
else {
  lock = ps(lockScript).trim();
  if (lock !== 'taken') die(`the GPU lock is ${lock} — try again when the card is free`, 5);
}
const results = [];
try {
  if (out.merged) results.push(await ollamaRoute(1, buildModelfile(stock, { from: remoteOf(out.merged) }), out.merged));
  else results.push({ route: 1, skipped: true, pass: false, error: 'no forge-spike-merged-mxfp4.gguf in --dir' });
  if (out.lora) results.push(await ollamaRoute(2, buildModelfile(stock, { from: BASE, adapter: remoteOf(out.lora) }), out.lora));
  else results.push({ route: 2, skipped: true, pass: false, error: 'no forge-spike-lora.gguf in --dir' });
  if (out.lora) results.push(await llamaRoute(3, out.lora));
  else results.push({ route: 3, skipped: true, pass: false, error: 'no forge-spike-lora.gguf in --dir' });
} finally { releaseLock(); }

// ---- 4. record and summarise ----
const first = results.find(r => r.pass);
const report = { stamp, host: HOST, hardware: 'rtx5070-12g', ollamaVersion, base: BASE, baseBlob, dir, manifest: manifest ? { files: manifest.files ?? null, versions: manifest.versions ?? null } : null, results, firstPassingRoute: first?.route ?? null, dryRun: dry };
say('\n=== summary ===');
for (const r of results) {
  say(`route ${r.route}${r.kind ? ` (${r.kind})` : ''}: ${r.dryRun ? 'dry run' : r.skipped ? 'SKIPPED' : r.pass ? 'PASS' : 'FAIL'}`
    + (r.tokensPerSecond != null ? `, ${r.tokensPerSecond.toFixed(1)} tok/s` : '') + (r.vramMiB != null ? `, ${r.vramMiB} MiB VRAM` : '')
    + (r.wallSeconds != null ? `, ${r.wallSeconds.toFixed(0)} s` : '') + (r.error ? ` — ${r.error}` : ''));
}
if (!dry) say(first ? `first passing route: ${first.route}${first.tokensPerSecond != null && first.tokensPerSecond < 5 ? ' (but under 5 tokens/s: tell Vaughn before plan 2)' : ''}` : 'no route passed: tell Vaughn before plan 2');
if (dry) { say(`\n[dry-run] would write ${OUT}/spike.json${post ? ' and POST one step:\'spike\' receipt per route' : ''}. Nothing was touched.`); process.exit(0); }
mkdirSync(OUT, { recursive: true });
writeFileSync(`${OUT}/spike.json`, JSON.stringify(report, null, 2) + '\n');
say(`wrote ${OUT}/spike.json`);
say(`the copied GGUFs stay in ${remoteDir} on fraymus-home; remove that folder when the spike is written up`);

if (post) {
  const { postForgeReceipt } = await import('./forge-client.mjs');
  for (const r of results.filter(x => !x.skipped && x.wallSeconds != null)) {
    const body = { step: 'spike', subject: `route-${r.route}`, artifactSha256: r.artifactSha256 ?? null,
      timing: { host: 'fraymus-home', hardware: 'rtx5070-12g', wallSeconds: r.wallSeconds, tokensIn: r.tokensIn ?? null, tokensOut: r.tokensOut ?? null },
      detail: { pass: r.pass, vramMiB: r.vramMiB ?? null, tokensPerSecond: r.tokensPerSecond ?? null, error: r.error ?? null } };
    try { const got = await postForgeReceipt(body); say(`receipt route-${r.route}: ${got.receiptId ?? got.id ?? JSON.stringify(got).slice(0, 80)}`); }
    catch (e) { console.error(`receipt route-${r.route} failed: ${e.message}`); process.exitCode = 7; }
  }
}
