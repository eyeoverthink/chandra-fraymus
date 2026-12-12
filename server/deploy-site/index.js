// Static-site deploy: a built site folder → a static target, only after a person approves, with a signed receipt.
//
//   requestDeploy({ siteDir, target })   → a pending request holding the site's Merkle root (sha256 over every file)
//   approveDeploy(id, { approver })      → re-hashes the folder (refuses if it changed since the request), runs the
//                                          adapter, and mints an SVA-ER/1 receipt with Chandra's key: site root, file
//                                          count, every file's sha256 as a Merkle entry, target, approver and time
//   rejectDeploy(id, { approver })       → closes the request; nothing is written
//   verifyDeploy(id)                     → the receipt verifies with the pinned key, and (folder / git-local) the
//                                          target still holds exactly the files that were hashed
//
// Adapters (pluggable: registerAdapter({ name, local, describe, check(target), deploy(ctx) })):
//   folder      — real, offline: copies the site into a folder (a "dist" export) and writes <folder>.zip beside it
//   git-local   — real, offline: commits the site as the tree of a branch in a LOCAL bare repository (no network;
//                 URLs are refused). The repo can then be pushed or served by a static host that watches it.
//   netlify     — real (round 6): uploads the hashed files as one zip to the Netlify deploy API and waits until the
//                 deploy is ready; token from NETLIFY_AUTH_TOKEN or the key store, never from a request
//   cloudflare-pages — documented stub: needs its token AND the approval, and still refuses to call out (describe()).
//
// The receipt also binds the quality gate the build passed (requestDeploy({ gate }) → gateRecord: pages, axe counts,
// Lighthouse minimums, the gate JSON's sha256; null when deployed ungated) and site.json's own sha256.
//
// HTTP: installSiteDeployRoutes(app) mounts /api/sites/deploy*. Every write there needs the 'admin' scope
// (ADMIN_API_ROUTES in server/mcp/auth.js). The approver and requester are the authenticated principal, or 'local' for a
// trusted loopback request without a token (actorOf): never a name from the request body.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { GIT_SAFE_CONFIG, gitEnv } from '../safe-exec.js';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mintSvaEr1 } from '@eyeoverthink/sva-gate/receipt';
import { db } from '../db.js';
import { DATA_DIR } from '../config.js';
import { appendChainedReceipt, signingKey, verifyReceipt } from '../fleet/receipts.js';
import { isSecretPath } from '../secret-paths.js';
import { KEYS_DIR, sealSecret, unsealSecret, writeSecretFile } from '../key-store.js';

export class DeployError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

db.exec(`CREATE TABLE IF NOT EXISTS site_deploys (id TEXT PRIMARY KEY, site_dir TEXT NOT NULL, adapter TEXT NOT NULL, target TEXT NOT NULL,
  site_root TEXT NOT NULL, files INTEGER, bytes INTEGER, status TEXT NOT NULL, requested_by TEXT, approver TEXT, note TEXT, meta TEXT,
  result TEXT, error TEXT, receipt_id TEXT, created_at INTEGER NOT NULL, decided_at INTEGER)`);
db.exec('CREATE INDEX IF NOT EXISTS idx_site_deploys_created ON site_deploys(created_at)');
// tool_receipts is made by server/fleet/receipts.js on import; site deploys add rows of kind 'site_deploy' to it

// ── hashing ──────────────────────────────────────────────────────────────────────────────────────────────────────────
const sha256 = b => createHash('sha256').update(b).digest();
const SKIP = new Set(['.git', '.chandra-deploy.json']);
function walk(dir, out = [], root = dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP.has(e.name)) continue;
    const f = join(dir, e.name);
    if (e.isDirectory()) walk(f, out, root);
    else if (e.isFile()) out.push(relative(root, f).split(sep).join('/'));
  }
  return out;
}
/**
 * Merkle root over a folder: leaf = sha256(0x00 ‖ path ‖ 0x00 ‖ sha256(bytes)), node = sha256(0x01 ‖ left ‖ right),
 * an odd node is promoted. Paths are sorted, so the root depends only on names and contents.
 */
export function hashSite(dir) {
  dir = resolve(dir);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new DeployError(`site folder not found: ${dir}`, 404);
  const files = walk(dir).sort().map(path => { const buf = readFileSync(join(dir, path)); return { path, sha256: sha256(buf).toString('hex'), bytes: buf.length }; });
  if (!files.length) throw new DeployError(`site folder is empty: ${dir}`);
  let level = files.map(f => sha256(Buffer.concat([Buffer.from([0]), Buffer.from(f.path, 'utf8'), Buffer.from([0]), Buffer.from(f.sha256, 'hex')])));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(i + 1 < level.length ? sha256(Buffer.concat([Buffer.from([1]), level[i], level[i + 1]])) : level[i]);
    level = next;
  }
  return { root: level[0].toString('hex'), files, count: files.length, bytes: files.reduce((s, f) => s + f.bytes, 0) };
}

// ── stored zip (PKZIP, no compression, CRC-32) ───────────────────────────────────────────────────────────────────────
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = b => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
export function zipFolder(dir, files) {
  const parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const data = readFileSync(join(dir, f.path)), name = Buffer.from(f.path, 'utf8'), crc = crc32(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
    local.writeUInt32LE(0, 10); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt16LE(0x0800, 8); cen.writeUInt16LE(0, 10);
    cen.writeUInt32LE(0, 12); cen.writeUInt32LE(crc, 16); cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    parts.push(local, name, data); central.push(cen, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

// ── adapters ─────────────────────────────────────────────────────────────────────────────────────────────────────────
const isUrlish = s => /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^[^/\\]+@[^:]+:/.test(s);
const git = (args, opts = {}) => execFileSync('git', [...GIT_SAFE_CONFIG, '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: gitEnv(), ...opts }).trim();   // r4 V-6: hardened git config + env
const MARKER = '.chandra-deploy.json';

const folderAdapter = {
  name: 'folder', local: true,
  describe: 'Copy the site into a local folder (a dist export any static host or CDN upload can use) and write <folder>.zip beside it. Offline.',
  check(target) {
    const p = [];
    if (!target.path || !isAbsolute(String(target.path))) p.push('folder target needs an absolute path');
    else if (existsSync(target.path) && readdirSync(target.path).length && !existsSync(join(target.path, MARKER))) p.push(`folder ${target.path} is not empty and was not made by a site deploy; refusing to replace its contents`);
    return p;
  },
  async deploy({ siteDir, target, hash, id }) {
    const out = resolve(target.path);
    if (existsSync(out)) for (const e of readdirSync(out)) rmSync(join(out, e), { recursive: true, force: true });
    for (const f of hash.files) { const to = join(out, f.path); mkdirSync(dirname(to), { recursive: true }); copyFileSync(join(siteDir, f.path), to); }
    writeFileSync(join(out, MARKER), JSON.stringify({ deployId: id, siteRoot: hash.root, files: hash.count, at: new Date().toISOString() }, null, 1));
    const result = { location: out };
    if (target.zip !== false) {
      const zipPath = target.zipPath ? resolve(target.zipPath) : `${out}.zip`;
      const zip = zipFolder(siteDir, hash.files);
      writeFileSync(zipPath, zip);
      Object.assign(result, { zip: zipPath, zipSha256: sha256(zip).toString('hex'), zipBytes: zip.length });
    }
    return result;
  },
  verify({ target, hash }) { return existsSync(target.path) ? hashSite(target.path).root === hash : false; },
};

const gitLocalAdapter = {
  name: 'git-local', local: true,
  describe: 'Commit the site as the whole tree of a branch (default gh-pages) in a LOCAL bare git repository. Offline; repository URLs are refused.',
  check(target) {
    const p = [];
    if (!target.repo || isUrlish(String(target.repo)) || !isAbsolute(String(target.repo))) p.push('git-local target needs an absolute local path in repo (URLs are refused: this adapter never touches the network)');
    else if (!existsSync(target.repo) && !target.create) p.push(`no repository at ${target.repo} (pass create: true to make a bare one)`);
    if (target.branch && !/^[A-Za-z0-9._/-]{1,100}$/.test(target.branch)) p.push('branch name has characters git refs do not allow');
    return p;
  },
  async deploy({ siteDir, target, hash, id, approver }) {
    const repo = resolve(target.repo), branch = target.branch || 'gh-pages';
    if (!existsSync(repo)) { mkdirSync(repo, { recursive: true }); git(['init', '--bare', '-q', repo]); }
    if (git(['--git-dir', repo, 'rev-parse', '--is-bare-repository']) !== 'true') throw new DeployError(`${repo} is not a bare repository`);
    const tmp = join(DATA_DIR, 'deploy-site', 'tmp'); mkdirSync(tmp, { recursive: true });
    const index = join(tmp, `index-${id}`);
    const env = gitEnv({ GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: 'Chandra site deploy', GIT_AUTHOR_EMAIL: 'deploy@chandra.local', GIT_COMMITTER_NAME: 'Chandra site deploy', GIT_COMMITTER_EMAIL: 'deploy@chandra.local' });
    try {
      git(['--git-dir', repo, '--work-tree', siteDir, 'add', '-A', '--', '.'], { env });
      const tree = git(['--git-dir', repo, 'write-tree'], { env });
      let parent = null; try { parent = git(['--git-dir', repo, 'rev-parse', '--verify', '-q', `refs/heads/${branch}`], { env }); } catch { /* new branch */ }
      const commit = git(['--git-dir', repo, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `site deploy ${id}\n\nsite-root: ${hash.root}\nfiles: ${hash.count}\napproved-by: ${approver}`], { env });
      git(['--git-dir', repo, 'update-ref', `refs/heads/${branch}`, commit, ...(parent ? [parent] : [])], { env });
      return { location: repo, branch, commit, tree, parent };
    } finally { rmSync(index, { force: true }); }
  },
  verify({ target, result }) {
    try { return git(['--git-dir', resolve(target.repo), 'rev-parse', `refs/heads/${result.branch}^{tree}`]) === result.tree; } catch { return false; }
  },
};

// A hosted target: token from the environment only (never from a request body), approval as for any deploy. This
// version stops before the network: it validates, then refuses with the documented call it would make.
const hostedStub = (name, envs, needs, api) => ({
  name, local: false, stub: true,
  describe: `STUB. Needs ${envs.join(' + ')} in the server environment, target fields ${needs.join(', ')}, and an approval. Would call: ${api}. This version never contacts the service.`,
  check(target) {
    const p = envs.filter(e => !process.env[e]).map(e => `${name} needs ${e} in the server environment (tokens are never taken from a request)`);
    for (const k of needs) if (!target[k]) p.push(`${name} target needs ${k}`);
    return p;
  },
  async deploy() { throw new DeployError(`${name} adapter is a stub in this version: nothing was sent. Use the folder or git-local target, then upload with the host's CLI.`, 501); },
});

// ── Netlify (round 6, real): zip upload to the Netlify deploy API ─────────────────────────────────────────────────────
// POST {api}/api/v1/sites/{siteId}/deploys with the site as a zip (Content-Type: application/zip, Bearer token), then
// GET {api}/api/v1/deploys/{id} until its state is "ready" (or "error", or waitMs passes). The zip holds exactly the
// files hashed at request time (approveDeploy re-hashes first), so the receipt's Merkle root and zipSha256 describe
// what Netlify received. The token comes only from the server: NETLIFY_AUTH_TOKEN, else data/keys/netlify-token.json
// ({ v: 1, token: <sealSecret> }, owner-only ACL; saveNetlifyToken writes it). Never from a request body, never logged,
// never in the receipt. NETLIFY_API_BASE may point the adapter at another API origin (https, or http on loopback only:
// the tests' fake server); the real default is https://api.netlify.com.
export const NETLIFY_TOKEN_FILE = 'netlify-token.json';
export function netlifyToken(env = process.env) {
  if (env.NETLIFY_AUTH_TOKEN) return String(env.NETLIFY_AUTH_TOKEN).trim();
  try { const f = join(KEYS_DIR, NETLIFY_TOKEN_FILE); if (existsSync(f)) return unsealSecret(JSON.parse(readFileSync(f, 'utf8')).token).toString('utf8').trim() || null; } catch { /* unreadable: treated as absent */ }
  return null;
}
/** Store a Netlify personal access token in the key store (sealed, owner-only). */
export function saveNetlifyToken(token) {
  const t = String(token || '').trim();
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(t)) throw new DeployError('that does not look like a Netlify personal access token');
  writeSecretFile(NETLIFY_TOKEN_FILE, JSON.stringify({ v: 1, token: sealSecret(Buffer.from(t, 'utf8')), note: 'Netlify personal access token for site deploys (server/deploy-site)' }));
  return true;
}
export function netlifyApiBase(env = process.env) {
  const raw = String(env.NETLIFY_API_BASE || 'https://api.netlify.com').replace(/\/+$/, '');
  let u; try { u = new URL(raw); } catch { return null; }
  const loop = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  return u.protocol === 'https:' || (u.protocol === 'http:' && loop) ? u.origin : null;
}
const netlifyAdapter = {
  name: 'netlify', local: false,
  describe: 'Upload the site to a Netlify site as one zip (Netlify deploy API), after a person approves, then wait until Netlify reports the deploy ready. Needs NETLIFY_AUTH_TOKEN (or the key store) and target.siteId (the Netlify site id or its *.netlify.app name).',
  check(target) {
    const p = [];
    if (!netlifyToken()) p.push('netlify needs NETLIFY_AUTH_TOKEN in the server environment or a token in the key store (saveNetlifyToken); tokens are never taken from a request');
    if (!target.siteId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(String(target.siteId))) p.push('netlify target needs siteId (the site id, or its name such as my-site.netlify.app)');
    if (!netlifyApiBase()) p.push('NETLIFY_API_BASE must be an https:// origin (http:// only on 127.0.0.1 / localhost)');
    return p;
  },
  async deploy({ siteDir, target, hash, id }) {
    const base = netlifyApiBase(), token = netlifyToken();
    const auth = { Authorization: `Bearer ${token}`, 'User-Agent': 'chandra-site-deploy' };
    const zip = zipFolder(siteDir, hash.files);
    // r8 L-4: redirects are never followed automatically with the Bearer token. A same-origin redirect is followed by
    // hand (at most 3 hops; 307/308 keep the method and body, others become GET); any other origin is refused before
    // anything, the token included, is sent there.
    const call = async (method, path, body, headers = {}) => {
      let res, url = `${base}${path}`;
      for (let hop = 0; ; hop++) {
        try { res = await fetch(url, { method, headers: { ...auth, ...headers }, body, redirect: 'manual', signal: AbortSignal.timeout(Number(target.timeoutMs) > 0 ? Math.min(600_000, Number(target.timeoutMs)) : 120_000) }); }
        catch (e) { throw new DeployError(`netlify ${method} ${path} failed: ${e.cause?.code || e.name || 'network error'}`, 502); }
        if (res.status < 300 || res.status > 399 || res.status === 304) break;
        let next; try { next = new URL(res.headers.get('location') || '', url); } catch { next = null; }
        try { await res.body?.cancel(); } catch { /* already closed */ }
        if (!next || next.origin !== new URL(base).origin) throw new DeployError(`netlify ${method} ${path} redirected to another origin (${next ? next.origin : 'no location'}); refused so the token is not sent there`, 502);
        if (hop >= 2) throw new DeployError(`netlify ${method} ${path} redirected too many times`, 502);
        if (![307, 308].includes(res.status)) { method = 'GET'; body = undefined; headers = {}; }
        url = next.href;
      }
      const text = await res.text();
      let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
      if (!res.ok) throw new DeployError(`netlify ${method} ${path} answered ${res.status}: ${String(json?.message || text || res.statusText).slice(0, 200)}`, 502);
      return json || {};
    };
    const title = encodeURIComponent(`chandra ${id} ${hash.root.slice(0, 12)}`);
    let d = await call('POST', `/api/v1/sites/${encodeURIComponent(target.siteId)}/deploys?title=${title}`, zip, { 'Content-Type': 'application/zip' });
    if (!d.id) throw new DeployError('netlify did not return a deploy id', 502);
    const until = Date.now() + Math.min(600_000, Math.max(0, Number(target.waitMs ?? 120_000)));
    const pause = Math.max(10, Math.min(10_000, Number(target.pollMs ?? 2000)));
    while (!['ready', 'error'].includes(d.state) && Date.now() < until) {
      await new Promise(r => setTimeout(r, pause));
      d = await call('GET', `/api/v1/deploys/${encodeURIComponent(d.id)}`);
    }
    if (d.state === 'error') throw new DeployError(`netlify deploy ${d.id} failed: ${String(d.error_message || 'error').slice(0, 200)}`, 502);
    return { location: d.deploy_ssl_url || d.ssl_url || d.url || null, siteUrl: d.ssl_url || d.url || null, netlifyDeployId: d.id, state: d.state || 'unknown', ready: d.state === 'ready', zipSha256: sha256(zip).toString('hex'), zipBytes: zip.length };
  },
};

const ADAPTERS = new Map();
export function registerAdapter(a) {
  if (!a?.name || typeof a.check !== 'function' || typeof a.deploy !== 'function') throw new Error('an adapter needs name, check(target) and deploy(ctx)');
  ADAPTERS.set(a.name, a);
}
registerAdapter(folderAdapter);
registerAdapter(gitLocalAdapter);
registerAdapter(netlifyAdapter);
registerAdapter(hostedStub('cloudflare-pages', ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'], ['project'], 'POST https://api.cloudflare.com/client/v4/accounts/{account}/pages/projects/{project}/deployments (Direct Upload manifest)'));
export const listAdapters = () => [...ADAPTERS.values()].map(a => ({ name: a.name, local: !!a.local, stub: !!a.stub, describe: a.describe }));

// ── requests, approvals, receipts ────────────────────────────────────────────────────────────────────────────────────
/**
 * What a deploy receipt says about the quality gate (server/media/site-builder.js runQualityGate): page count, axe
 * counts by impact, the no-JS check, Lighthouse minimum scores and worst LCP/CLS, and the sha256 of the full gate JSON
 * (keep that JSON to prove these numbers came from it).
 */
export function gateRecord(g) {
  if (!g) return null;
  const runs = g.lighthouse?.runs || [];
  return {
    ok: !!g.ok, pages: Array.isArray(g.pages) ? g.pages.length : null, at: g.at || null, thresholds: g.thresholds || null,
    axe: g.axe ? { pages: g.axe.pages, violations: g.axe.violations, critical: g.axe.critical, serious: g.axe.serious, moderate: g.axe.moderate, minor: g.axe.minor } : null,
    noJsHidden: Array.isArray(g.noJs) ? g.noJs.reduce((s, x) => s + (x.hidden || 0), 0) : null,
    // round 24: which widths the no-sideways-scroll check measured (320 px reflow among them) and what it found
    overflow: g.overflow ? { widths: g.overflow.widths, checked: g.overflow.checked, scrolling: (g.overflow.list || []).length } : null,
    lighthouse: g.lighthouse ? { formFactor: g.lighthouse.formFactor, pages: runs.length, min: g.lighthouse.min, maxLcpMs: runs.length ? Math.max(...runs.map(r => r.lcpMs || 0)) : null, maxCls: runs.length ? Math.max(...runs.map(r => r.cls || 0)) : null } : null,
    failures: (g.failures || []).length,
    sha256: sha256(Buffer.from(JSON.stringify(g))).toString('hex'),
  };
}
const cleanTarget = t => JSON.parse(JSON.stringify(t, (k, v) => (/token|secret|password|key$/i.test(k) ? undefined : v)));
const view = (r, full = false) => r && {
  id: r.id, siteDir: r.site_dir, adapter: r.adapter, target: JSON.parse(r.target), siteRoot: r.site_root, files: r.files, bytes: r.bytes,
  status: r.status, requestedBy: r.requested_by, approver: r.approver, note: r.note, meta: r.meta ? JSON.parse(r.meta) : null,
  result: r.result ? JSON.parse(r.result) : null, error: r.error, receiptId: r.receipt_id, createdAt: r.created_at, decidedAt: r.decided_at,
  ...(full && r.receipt_id ? (() => { const x = db.prepare('SELECT receipt, deliverable FROM tool_receipts WHERE id = ?').get(r.receipt_id); return x ? { receipt: JSON.parse(x.receipt), deliverable: x.deliverable } : {}; })() : {}),
};
export const getDeploy = (id, full = true) => view(db.prepare('SELECT * FROM site_deploys WHERE id = ?').get(String(id)), full);
export const listDeploys = ({ limit = 30, status = null } = {}) =>
  db.prepare(`SELECT * FROM site_deploys ${status ? 'WHERE status = ?' : ''} ORDER BY created_at DESC LIMIT ?`).all(...(status ? [String(status)] : []), Math.min(200, Math.max(1, parseInt(limit, 10) || 30))).map(r => view(r));

/** A pending deploy. Validates the target now (a stub without its token is refused here), hashes the site. */
export function requestDeploy({ siteDir, target, requestedBy = 'operator', note = null, meta = null, gate = null } = {}) {
  if (!siteDir) throw new DeployError('siteDir is required');
  if (gate) meta = { ...(meta || {}), gate: gateRecord(gate) };   // a raw runQualityGate result → its receipt record
  const a = ADAPTERS.get(target?.adapter);
  if (!a) throw new DeployError(`unknown adapter ${JSON.stringify(target?.adapter)} (have: ${[...ADAPTERS.keys()].join(', ')})`);
  const problems = a.check(target);
  if (problems.length) throw new DeployError(`deploy refused: ${problems.join('; ')}`);
  const hash = hashSite(siteDir);
  const id = 'sd-' + randomUUID().slice(0, 12);
  db.prepare(`INSERT INTO site_deploys (id, site_dir, adapter, target, site_root, files, bytes, status, requested_by, note, meta, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`).run(id, resolve(siteDir), a.name, JSON.stringify(cleanTarget(target)), hash.root, hash.count, hash.bytes, String(requestedBy).slice(0, 120), note ? String(note).slice(0, 500) : null, meta ? JSON.stringify(meta) : null, Date.now());
  return getDeploy(id, false);
}

/**
 * Separation of duties (red-team r4 V-9, 2026-12-07): whoever requested a deploy cannot also approve it. The one
 * exception is the single local operator ('local': a trusted loopback request with no token), and only while
 * CHANDRA_DEPLOY_SELF_APPROVE allows it: 'local' (default) lets 'local' approve its own request, 'off' lets nobody,
 * 'all' lets every principal (not recommended). Authenticated principals never self-approve by default.
 */
export function selfApprovalAllowed(principal, env = process.env) {
  const mode = String(env.CHANDRA_DEPLOY_SELF_APPROVE || 'local').toLowerCase();
  return mode === 'all' || (mode === 'local' && principal === 'local');
}

/** A person's yes: deploy exactly the files that were hashed at request time, then sign what happened. */
export async function approveDeploy(id, { approver } = {}) {
  if (!approver || !String(approver).trim()) throw new DeployError('approver is required (who said yes)');
  approver = String(approver).trim().slice(0, 120);
  const row = db.prepare('SELECT * FROM site_deploys WHERE id = ?').get(String(id));
  if (!row) throw new DeployError('no such deploy request', 404);
  if (row.status !== 'pending') throw new DeployError(`deploy ${id} is ${row.status}, not pending`, 409);
  if (row.requested_by && row.requested_by.toLowerCase() === approver.toLowerCase() && !selfApprovalAllowed(approver)) {
    throw new DeployError(`${approver} requested deploy ${id} and cannot also approve it: another person must (CHANDRA_DEPLOY_SELF_APPROVE)`, 403);
  }
  const target = JSON.parse(row.target), a = ADAPTERS.get(row.adapter);
  const problems = a.check(target);
  const hash = hashSite(row.site_dir);
  const t = Date.now();
  if (hash.root !== row.site_root) {
    db.prepare("UPDATE site_deploys SET status = 'stale', approver = ?, decided_at = ?, error = ? WHERE id = ?").run(approver, t, 'the site changed after the request; request again', id);
    throw new DeployError(`the site changed after deploy ${id} was requested (root ${row.site_root.slice(0, 12)}… → ${hash.root.slice(0, 12)}…); request a new deploy`, 409);
  }
  let result = null, error = null;
  if (problems.length) error = problems.join('; ');
  else { try { result = await a.deploy({ siteDir: row.site_dir, target, hash, id, approver }); } catch (e) { error = e.message; } }
  const outcome = error ? 'failed' : 'deployed';
  const iso = x => new Date(x).toISOString();
  const meta = row.meta ? JSON.parse(row.meta) : {};
  // the signed statement binds the quality gate that let this build through (null: deployed without a gate) and the
  // site's own file hashes: the Merkle root over every file, and site.json (the spec + build report) on its own
  const siteJson = hash.files.find(f => f.path === 'site.json');
  const rSan = {
    kind: 'site.deploy', deployId: id, outcome,
    site: { merkleRoot: hash.root, files: hash.count, bytes: hash.bytes, siteJsonSha256: siteJson ? siteJson.sha256 : null, hashing: 'sha256; leaf=H(0x00|path|0x00|H(file)), node=H(0x01|L|R)' },
    gate: meta.gate ?? null,
    ...(meta.rollbackOf ? { rollbackOf: meta.rollbackOf } : {}),
    target: { adapter: a.name, ...cleanTarget(target), ...(result ? { location: result.location, ...(result.commit ? { commit: result.commit, branch: result.branch } : {}), ...(result.zipSha256 ? { zipSha256: result.zipSha256, zipBytes: result.zipBytes } : {}), ...(result.netlifyDeployId ? { netlifyDeployId: result.netlifyDeployId, state: result.state } : {}) } : {}) },
    approver, approvedAt: iso(t), requestedBy: row.requested_by, requestedAt: iso(row.created_at), ...(error ? { error } : {}),
  };
  const events = [
    { kind: 'deploy.requested', ts: iso(row.created_at), actor: row.requested_by || 'operator', data: { deployId: id, siteRoot: row.site_root, adapter: a.name } },
    ...(meta.gate ? [{ kind: 'site.gate', ts: meta.gate.at || iso(row.created_at), actor: 'chandra', data: meta.gate }] : []),
    { kind: 'deploy.approved', ts: iso(t), actor: approver, data: { deployId: id } },
    ...hash.files.slice(0, 5000).map(f => ({ kind: 'site.file', ts: iso(t), actor: 'chandra', data: { path: f.path, sha256: f.sha256, bytes: f.bytes } })),
    { kind: error ? 'deploy.failed' : 'deploy.done', ts: iso(Date.now()), actor: 'chandra', data: { deployId: id, outcome } },
  ];
  // r4 V-7: the deploy receipt is the next link of the signed receipt chain (seq + prevHash signed inside it), and the
  // chain head is re-anchored outside the database, so deleting this receipt or any newer one is detected by verifyChain()
  const receiptId = appendChainedReceipt({ kind: 'site_deploy', runId: null, approvalId: id, agentId: null, toolCalls: 1, approvals: 1, refusals: 0, decision: outcome, t: Date.now() },
    chain => mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `site_deploy_${id}`, rSan: { ...rSan, chain }, events, keypair: signingKey() }));
  db.prepare('UPDATE site_deploys SET status = ?, approver = ?, decided_at = ?, result = ?, error = ?, receipt_id = ? WHERE id = ?')
    .run(outcome, approver, t, result ? JSON.stringify(result) : null, error, receiptId, id);
  return getDeploy(id, true);
}

export function rejectDeploy(id, { approver = 'operator', reason = '' } = {}) {
  const row = db.prepare('SELECT status FROM site_deploys WHERE id = ?').get(String(id));
  if (!row) throw new DeployError('no such deploy request', 404);
  if (row.status !== 'pending') throw new DeployError(`deploy ${id} is ${row.status}, not pending`, 409);
  db.prepare("UPDATE site_deploys SET status = 'rejected', approver = ?, decided_at = ?, error = ? WHERE id = ?").run(String(approver).slice(0, 120), Date.now(), reason ? `rejected: ${String(reason).slice(0, 300)}` : 'rejected', id);
  return getDeploy(id, false);
}

/** The receipt checks out with Chandra's pinned key, binds this deploy's root, and the target still matches it. */
export function verifyDeploy(id) {
  const d = getDeploy(id, true);
  if (!d) throw new DeployError('no such deploy', 404);
  if (!d.receipt) return { ok: false, why: `deploy is ${d.status}; no receipt yet` };
  const check = verifyReceipt(d.receipt, d.deliverable);
  let bound = false;
  try { const r = JSON.parse(d.deliverable); bound = r.site?.merkleRoot === d.siteRoot && r.deployId === d.id; } catch { /* not ours */ }
  const a = ADAPTERS.get(d.adapter);
  const targetMatches = d.status === 'deployed' && a.verify ? a.verify({ target: d.target, hash: d.siteRoot, result: d.result }) : null;
  return { ok: check.outcome === 'verified' && bound && targetMatches !== false, receipt: check.outcome, boundToSite: bound, targetMatches, siteRoot: d.siteRoot };
}

// ── HTTP ─────────────────────────────────────────────────────────────────────────────────────────────────────────────
// Where routes may read sites from and write targets to. Module callers (tests, the CMS) pass absolute paths directly.
export const SITES_ROOT = join(DATA_DIR, 'sites');
export const EXPORT_ROOT = join(DATA_DIR, 'site-exports');
export const REPO_ROOT = join(DATA_DIR, 'site-repos');
/** Strip leading/trailing '-' in linear time (CodeQL js/polynomial-redos: /^-+|-+$/ is quadratic on long dash runs). */
const trimDashes = s => { let a = 0, b = s.length; while (a < b && s[a] === '-') a++; while (b > a && s[b - 1] === '-') b--; return s.slice(a, b); };
const slug = s => trimDashes(String(s || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-')).slice(0, 60);
const inside = (root, p) => { const r = relative(resolve(root), resolve(p)); return r && !r.startsWith('..') && !isAbsolute(r); };

/** Turn a route body's { site, target: { adapter, name, branch, … } } into confined absolute paths. */
export function routeTarget(body = {}) {
  const site = slug(body.site);
  if (!site) throw new DeployError('site (a slug under data/sites) is required');
  // r4 V-9: a body siteDir may only name a built site (data/sites or a CMS release under data/site-cms), never another
  // data folder such as data/keys
  const siteDir = body.siteDir && (inside(SITES_ROOT, body.siteDir) || inside(join(DATA_DIR, 'site-cms'), body.siteDir)) && !isSecretPath(resolve(body.siteDir)) ? resolve(body.siteDir) : join(SITES_ROOT, site);
  const t = { ...(body.target || {}) };
  const name = slug(t.name || site);
  if (t.adapter === 'folder') { delete t.zipPath; t.path = join(EXPORT_ROOT, name); }
  else if (t.adapter === 'git-local') { t.repo = join(REPO_ROOT, `${name}.git`); t.create = true; }
  for (const k of Object.keys(t)) if (/token|secret|password/i.test(k)) delete t[k];
  return { siteDir, target: t };
}

/**
 * Who is acting: the authenticated principal (a token's user), else 'local' (a trusted loopback request with no token;
 * network-exposed deployments always have a principal: server/mcp/auth.js requireApiAuth). Never a request body field:
 * a self-asserted name in the body used to become the signed approver (round-3 audit D5).
 */
export const actorOf = req => {
  const p = req?.principal;
  const id = p && (p.name || p.sub || p.tokenId || p.id);
  return id ? String(id).slice(0, 120) : 'local';
};
const who = actorOf;

export function installSiteDeployRoutes(app) {
  const route = fn => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(e => (e.status ? res.status(e.status).json({ error: e.message }) : next(e)));
  // ADMIN SCOPE: every POST below must be listed in ADMIN_API_ROUTES (server/mcp/auth.js): /^\/api\/sites\/deploy(\/|$)/i
  app.get('/api/sites/deploy/adapters', route((req, res) => res.json({ adapters: listAdapters() })));
  app.get('/api/sites/deploy', route((req, res) => res.json({ deploys: listDeploys({ limit: req.query.limit, status: req.query.status }) })));
  app.get('/api/sites/deploy/:id', route((req, res) => { const d = getDeploy(req.params.id); if (!d) return res.status(404).json({ error: 'no such deploy' }); res.json({ ...d, check: d.receipt ? verifyDeploy(d.id) : null }); }));
  app.post('/api/sites/deploy', route((req, res) => {
    const { siteDir, target } = routeTarget(req.body || {});
    res.status(201).json(requestDeploy({ siteDir, target, requestedBy: who(req) || 'operator', note: req.body?.note }));
  }));
  app.post('/api/sites/deploy/:id/approve', route(async (req, res) => {
    const d = await approveDeploy(req.params.id, { approver: who(req) });   // the principal, or 'local'; never the body
    res.json({ ...d, check: verifyDeploy(d.id) });
  }));
  app.post('/api/sites/deploy/:id/reject', route((req, res) => res.json(rejectDeploy(req.params.id, { approver: who(req) || 'operator', reason: req.body?.reason }))));
}

/** Agent tool: agents may ASK for a deploy; only a person's approval (route or Site CMS panel) runs it. */
export function createSiteDeployTools() {
  return [{
    name: 'sites.deploy_request', group: 'skill', risk: 'low',
    description: 'Ask to deploy a built static site (data/sites/<site>) to a target: "folder" (export + zip under data/site-exports), "git-local" (a branch in a local bare repo under data/site-repos) or "netlify" (zip upload to a Netlify site: target siteId; the token comes from the server); cloudflare-pages is a stub. This only creates a PENDING request with the site\'s Merkle root: a person must approve it (Site CMS panel or POST /api/sites/deploy/<id>/approve) before anything is written, and the deploy is then receipted (signed SVA-ER/1).',
    parameters: { type: 'object', properties: { site: { type: 'string', description: 'site slug under data/sites' }, adapter: { type: 'string', enum: ['folder', 'git-local', 'netlify', 'cloudflare-pages'] }, name: { type: 'string', description: 'export folder / repo name (default: the site slug)' }, branch: { type: 'string' }, note: { type: 'string' } }, required: ['site', 'adapter'] },
    execute: async ({ args = {}, agentId = null } = {}) => {
      try {
        const { siteDir, target } = routeTarget({ site: args.site, target: { adapter: args.adapter, name: args.name, branch: args.branch, siteId: args.siteId, project: args.project } });
        const d = requestDeploy({ siteDir, target, requestedBy: agentId ? `agent:${agentId}` : 'agent', note: args.note });
        return { ...d, next: `Pending. A person approves at POST /api/sites/deploy/${d.id}/approve or in the Site CMS panel.` };
      } catch (e) { return { error: e.message }; }
    },
  }];
}
