// Sandboxed dynamic verification (DAST), part 5: running the client's app in Docker (2026-12-12).
//
// This reuses the hardened sandbox in server/sandbox/docker.js and weakens none of it:
//   - the engine preflight IS docker.js's health(): a local Linux engine with memory, swap, PID and CPU quota support,
//     runc, the built-in seccomp profile, the image installed locally by its immutable sha256 id (never pulled) and
//     declaring no implicit volumes. If it does not pass, nothing is created.
//   - the same CLI pinning: a local endpoint only, an empty nonexistent --config folder, a minimal CLI environment.
//   - the same container flags: --pull never, --network none, --read-only, a nosuid/nodev/noexec /tmp tmpfs,
//     --pid private, --ipc none, --cgroupns private, runc, --cap-drop ALL, no-new-privileges, user 65534:65534,
//     --log-driver none, env -i (no image or host environment), no published ports.
// The differences an app run needs are bounded and checked: 2 CPUs, 1 GiB (no swap), 64 PIDs, a 64 MiB /tmp, 120 s in
// total, and one extra mount: a FRESH Docker volume holding a copy of the repo (streamed in as a tar through a helper
// container that never starts), mounted read-only at /app. The host repo is never mounted.
// Order: create the container, inspect it and verify every flag the daemon applied BEFORE `docker start` (no client
// code runs until the policy is proven), start it, verify again while it runs, then run the probe inside it with
// `docker exec` (probe-script.js explains why inside). At the end, on every path, the container, the helper and the
// volume are removed and their absence confirmed; if that cannot be confirmed the runner refuses further runs until
// an operator cleans up and Chandra restarts (the same quarantine rule as docker.js).
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createDockerSandbox } from '../../sandbox/docker.js';
import { DEFAULT_DOCKER_PATH, localDockerEndpoint } from '../../sandbox/resource-identity.js';
import { IMAGE_DIGEST } from './config.js';
import { listTree, pipeTar } from './tar.js';

const exec = promisify(execFile);
export const DAST_LIMITS = Object.freeze({ cpus: 2, nanoCpus: 2_000_000_000, memoryBytes: 1024 * 1024 * 1024, pids: 64,
  tmpfsBytes: 64 * 1024 * 1024, totalMs: 120_000, readyMs: 30_000, maxOutputBytes: 16 * 1024 * 1024 });
export const DAST_LABEL = 'fraymus.dast.run';
const TMPFS = 'rw,nosuid,nodev,noexec,size=64m,mode=1777';
const PATH_ENV = 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const delay = (ms) => new Promise(r => setTimeout(r, ms));
const failure = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

function minimalEnvironment() {
  const result = {};
  for (const name of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
    const value = process.env[name] ?? (name === 'PATH' ? process.env.Path : undefined);
    if (typeof value === 'string') result[name] = value;
  }
  return result;
}

/** The container's argv after the image: env -i with only the sandbox's own variables and the owner's test values. */
export function containerCommand({ argv, port, env = {} }) {
  return ['-i', 'HOME=/tmp', 'TMPDIR=/tmp', PATH_ENV, `PORT=${port}`, ...Object.entries(env).map(([k, v]) => `${k}=${v}`), ...argv];
}

/** The `docker create` arguments of the app container (exported so tests can read the exact policy). */
export function appCreateArgs({ name, label, image, volume, cmd }) {
  return ['create', '--name', name, '--label', `${DAST_LABEL}=${label}`,
    '--pull', 'never', '--network', 'none', '--read-only', '--tmpfs', '/tmp:' + TMPFS,
    '--mount', `type=volume,src=${volume},dst=/app,readonly`,
    '--pid', 'private', '--ipc', 'none', '--cgroupns', 'private', '--runtime', 'runc',
    '--memory', '1g', '--memory-swap', '1g', '--cpus', '2', '--pids-limit', String(DAST_LIMITS.pids),
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', '65534:65534',
    '--workdir', '/app', '--log-driver', 'none', '--no-healthcheck', '--entrypoint', '/usr/bin/env', image, ...cmd];
}

/**
 * Verify what the daemon applied to the app container. `running`: true (must be running), false (created, not yet
 * started). Throws dast_policy_mismatch naming the first check that failed.
 */
export function verifyDastContainer(container, { name, image, volume, cmd, running }) {
  const h = container?.HostConfig || {}, c = container?.Config || {};
  const fail = (why) => { throw failure('dast_policy_mismatch', `Docker did not apply the required isolation policy (${why}); nothing was run`); };
  if (container?.Name !== '/' + name) fail('container name');
  if (container.Image !== image) fail('image id');
  if (running === true && container.State?.Running !== true) fail('not running');
  if (running === false && (container.State?.Running === true || container.State?.Status !== 'created')) fail('started before verification');
  if (c.User !== '65534:65534') fail('user');
  if (c.WorkingDir !== '/app') fail('working directory');
  if (h.ReadonlyRootfs !== true) fail('read-only root');
  if (JSON.stringify(c.Entrypoint) !== JSON.stringify(['/usr/bin/env'])) fail('entrypoint');
  if (JSON.stringify(c.Cmd) !== JSON.stringify(cmd)) fail('command');
  if (h.Privileged !== false) fail('privileged');
  if (h.NetworkMode !== 'none') fail('network');
  if ((h.Binds && h.Binds.length) || (h.VolumesFrom && h.VolumesFrom.length) || (c.Volumes && Object.keys(c.Volumes).length)) fail('host or implicit mounts');
  const m = h.Mounts || [];
  if (m.length !== 1 || m[0].Type !== 'volume' || m[0].Source !== volume || m[0].Target !== '/app' || m[0].ReadOnly !== true) fail('repo volume must be the only mount, read-only at /app');
  if (!Array.isArray(container.Mounts) || !container.Mounts.every(x => (x.Type === 'volume' && x.Name === volume && x.Destination === '/app' && x.RW === false) || (x.Type === 'tmpfs' && x.Destination === '/tmp'))) fail('mounted filesystems');
  if (h.Memory !== DAST_LIMITS.memoryBytes || h.MemorySwap !== DAST_LIMITS.memoryBytes) fail('memory limit');
  if (h.NanoCpus !== DAST_LIMITS.nanoCpus) fail('CPU limit');
  if (h.PidsLimit !== DAST_LIMITS.pids) fail('PID limit');
  if (!Array.isArray(h.CapDrop) || !h.CapDrop.some(v => String(v).toUpperCase() === 'ALL')) fail('capabilities not dropped');
  if ((h.CapAdd && h.CapAdd.length) || (h.Devices && h.Devices.length) || (h.DeviceRequests && h.DeviceRequests.length) || (h.DeviceCgroupRules && h.DeviceCgroupRules.length)) fail('added capabilities or devices');
  if (h.PidMode !== 'private' || h.IpcMode !== 'none' || h.CgroupnsMode !== 'private' || h.Runtime !== 'runc') fail('namespaces or runtime');
  if (!['', 'private', undefined].includes(h.UTSMode) || h.UsernsMode === 'host') fail('UTS or user namespace');
  if (h.PublishAllPorts !== false || (h.PortBindings && Object.keys(h.PortBindings).length)) fail('published ports');
  const opts = h.SecurityOpt;
  if (!Array.isArray(opts) || !opts.length || !opts.every(v => /^no-new-privileges(?:=true)?$/.test(v))) fail('security options');
  if (h.LogConfig?.Type !== 'none') fail('log driver');
  const tmp = h.Tmpfs?.['/tmp'];
  const t = typeof tmp === 'string' ? new Set(tmp.split(',')) : new Set();
  if (Object.keys(h.Tmpfs || {}).length !== 1 || !['rw', 'nosuid', 'nodev', 'noexec', 'mode=1777'].every(v => t.has(v)) || !(t.has('size=64m') || t.has(`size=${DAST_LIMITS.tmpfsBytes}`))) fail('tmpfs');
}

/**
 * The Docker runner. `image` must be an immutable sha256 image id. execFileImpl / spawnImpl / sandboxFactory are
 * process seams for tests (the same seams docker.js has).
 */
export function createDastDockerRunner({ image, dockerPath = DEFAULT_DOCKER_PATH,
  dockerHost = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock',
  execFileImpl = exec, spawnImpl = spawn, sandboxFactory = createDockerSandbox, cleanupTimeoutMs = 15_000, totalMs = DAST_LIMITS.totalMs } = {}) {
  const host = localDockerEndpoint(dockerHost);
  const configDir = path.join(os.tmpdir(), 'fraymus-empty-docker-config-' + randomUUID());   // never created: no credentials
  const globalArgs = Object.freeze(['--host', host, '--config', configDir]);
  const cliEnv = Object.freeze(minimalEnvironment());
  const quarantined = new Set();
  let busy = false;

  const command = (args, timeout = 10_000) => execFileImpl(dockerPath, [...globalArgs, ...args], {
    encoding: 'utf8', timeout: Math.max(1, Math.floor(timeout)), maxBuffer: 1024 * 1024, windowsHide: true, shell: false, killSignal: 'SIGKILL', env: { ...cliEnv } });
  const missing = (e) => /No such (?:container|object|volume)|no such volume/i.test(`${e?.stderr || ''}\n${e?.message || ''}`);

  async function health() {
    if (typeof image !== 'string' || !IMAGE_DIGEST.test(image)) return { available: false, reason: 'the Node image must be configured as an immutable sha256 image id (CHANDRA_DAST_IMAGE_NODE)' };
    if (quarantined.size) return { available: false, reason: `cleanup of an earlier dynamic run is unconfirmed (${[...quarantined].join(', ')}): remove them by hand and restart Chandra` };
    let h;
    try { h = await sandboxFactory({ dockerPath, dockerHost, images: { javascript: image, python: image }, execFileImpl }).health(); }
    catch (e) { return { available: false, reason: `the Docker preflight failed (${String(e?.message || e).slice(0, 160)})` }; }
    if (!h?.available) return { available: false, reason: h?.reason || 'the local Docker engine is unavailable' };
    return { available: true, engineId: h.engineId, engineVersion: h.engineVersion, seccomp: h.seccomp };
  }

  function spawnPipe(args, { feed = null, input = null, timeoutMs, outCap = DAST_LIMITS.maxOutputBytes }) {
    return new Promise((resolveP) => {
      let child;
      try { child = spawnImpl(dockerPath, [...globalArgs, ...args], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...cliEnv } }); }
      catch (e) { resolveP({ code: null, error: e, stdout: '', stderr: '' }); return; }
      const out = [], err = []; let got = 0, overflow = false, timedOut = false, feedError = null, settled = false;
      const kill = () => { try { child.kill('SIGKILL'); } catch { /* cleanup still runs */ } };
      const timer = setTimeout(() => { timedOut = true; kill(); }, Math.max(1, timeoutMs));
      child.stdout.on('data', (b) => { got += b.length; if (got <= outCap) out.push(Buffer.from(b)); else { overflow = true; kill(); } });
      child.stderr.on('data', (b) => { if (err.reduce((n, x) => n + x.length, 0) < 64 * 1024) err.push(Buffer.from(b)); });
      child.stdin.on('error', () => { /* the process may exit before reading everything */ });
      const done = (code) => { if (settled) return; settled = true; clearTimeout(timer); resolveP({ code: Number.isInteger(code) ? code : null, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8').slice(0, 4000), timedOut, overflow, feedError, fed: feedResult }); };
      let feedResult = null;
      child.once('error', (e) => { feedError = feedError || e; done(null); });
      child.once('close', done);
      if (feed) Promise.resolve().then(() => feed(child.stdin)).then(v => { feedResult = v; }, (e) => { feedError = e; kill(); });
      else child.stdin.end(input ?? '');
    });
  }

  async function removeAll(names, volume) {
    // Remove, then confirm absence; two clean passes in a row are needed (a create still in flight would show up)
    const deadline = Date.now() + cleanupTimeoutMs;
    let clean = 0, left = [];
    while (Date.now() < deadline) {
      const t = () => Math.max(1, Math.min(3000, deadline - Date.now()));
      left = [];
      for (const n of names) {
        try { await command(['rm', '-f', '--', n], t()); } catch { /* confirmed below */ }
        try { await command(['container', 'inspect', '--format', '{{.Id}}', n], t()); left.push(`container:${n}`); }
        catch (e) { if (!missing(e)) left.push(`container:${n}`); }
      }
      if (!left.length) {                                        // a volume in use cannot be removed: containers first
        try { await command(['volume', 'rm', '-f', volume], t()); } catch { /* confirmed below */ }
        try { await command(['volume', 'inspect', '--format', '{{.Name}}', volume], t()); left.push(`volume:${volume}`); }
        catch (e) { if (!missing(e)) left.push(`volume:${volume}`); }
      } else left.push(`volume:${volume}`);
      if (!left.length) { if (++clean >= 2) return { confirmed: true, removed: [...names, volume] }; }
      else clean = 0;
      await delay(Math.min(150, Math.max(0, deadline - Date.now())));
    }
    for (const x of left.length ? left : [`volume:${volume}`]) quarantined.add(x);
    return { confirmed: false, left: left.length ? left : [`volume:${volume}`] };
  }

  /** Run the app and the probe. Resolves to { termination, exitCode, stdout, treeHash, copied, engineId, cleanup, ... }. */
  async function run({ repoDir, argv, port, env = {}, script }) {
    if (busy) throw failure('dast_busy', 'a dynamic run is already going');
    busy = true;
    const id = randomUUID().replace(/-/g, '').slice(0, 16);
    const name = `fraymus-dast-${id}`, helper = `fraymus-dast-copy-${id}`, volume = `fraymus-dast-vol-${id}`;
    const started = Date.now(), deadline = started + totalMs;
    const remain = (cap = totalMs) => Math.max(1, Math.min(cap, deadline - Date.now()));
    const audit = { id, image, container: name, volume, stage: 'preflight', isolationVerified: false, appStarted: false, codeMayHaveRun: false };
    let created = false, result = null, caught = null;
    try {
      const h = await health();
      if (!h.available) throw failure('dast_unavailable', h.reason);
      audit.engineId = h.engineId;
      audit.stage = 'copy';
      const tree = await listTree(repoDir);
      created = true;                                          // from here on, cleanup is mandatory
      await command(['volume', 'create', '--label', `${DAST_LABEL}=${id}`, volume], remain(15_000));
      await command(['create', '--name', helper, '--label', `${DAST_LABEL}=${id}`, '--pull', 'never', '--network', 'none',
        '--mount', `type=volume,src=${volume},dst=/app,volume-nocopy`, '--entrypoint', '/usr/bin/env', image, 'true'], remain(15_000));
      const cp = await spawnPipe(['cp', '-', `${helper}:/app`], { feed: (stdin) => pipeTar(tree, stdin), timeoutMs: remain() });
      if (cp.code !== 0 || cp.feedError || cp.timedOut) throw failure('dast_copy_failed', `copying the repo into the sandbox volume failed (${cp.timedOut ? 'timeout' : String(cp.feedError?.message || cp.stderr || `exit ${cp.code}`).slice(0, 160)})`);
      audit.treeHash = cp.fed; audit.copied = { files: tree.files.length, bytes: tree.bytes, leftOut: tree.left };
      await command(['rm', '-f', '--', helper], remain(15_000));
      audit.stage = 'create';
      const cmd = containerCommand({ argv, port, env });
      await command(appCreateArgs({ name, label: id, image, volume, cmd }), remain(15_000));
      verifyDastContainer(JSON.parse((await command(['container', 'inspect', '--format', '{{json .}}', name], remain(10_000))).stdout), { name, image, volume, cmd, running: false });
      audit.stage = 'start';
      audit.codeMayHaveRun = true;
      await command(['start', name], remain(15_000));
      audit.appStarted = true;
      const live = JSON.parse((await command(['container', 'inspect', '--format', '{{json .}}', name], remain(10_000))).stdout);
      if (live?.State?.Running !== true) {
        verifyDastContainer(live, { name, image, volume, cmd, running: null });
        audit.isolationVerified = true;
        result = { termination: 'app-exited', exitCode: live?.State?.ExitCode ?? null, stdout: '' };
      } else {
        verifyDastContainer(live, { name, image, volume, cmd, running: true });
        audit.isolationVerified = true;
        audit.stage = 'probe';
        const r = await spawnPipe(['exec', '-i', '--user', '65534:65534', '--workdir', '/tmp', name, '/usr/local/bin/node', '--input-type=module', '-'], { input: script, timeoutMs: remain() });
        result = { termination: r.timedOut ? 'timeout' : r.overflow ? 'output_limit' : r.code === 0 ? 'exit' : 'probe_failed', exitCode: r.code, stdout: r.stdout };
      }
    } catch (e) { caught = e; }
    finally {
      try { audit.cleanup = created ? await removeAll([name, helper], volume) : { confirmed: true, notCreated: true }; }
      finally { busy = false; }
    }
    audit.ms = Date.now() - started;
    if (caught) {
      const code = typeof caught.code === 'string' && /^dast_/.test(caught.code) ? caught.code : 'dast_failed';
      throw failure(code, code === 'dast_failed' ? `the sandbox run failed (${String(caught.message || caught).slice(0, 200)})` : caught.message, { dastAudit: audit });
    }
    return { ...result, ...audit, engine: 'docker', isolation: 'docker-linux', network: false, hostMounts: false, limits: DAST_LIMITS };
  }

  return { kind: 'docker', image, health, run };
}
