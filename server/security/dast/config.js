// Sandboxed dynamic verification (DAST), part 1: the owner's run settings (2026-12-12, approved by the owner).
//
// The `dynamic` section of the scanned repo's .chandra-security.json says how to start the app and which TEST values to
// probe it with. It is read as data only: the start command is split into an argv (no shell ever sees it), the port is
// a plain number, and the environment holds only the names and values written there. Nothing from Chandra's own
// environment is ever added, so a host secret cannot reach the container. A value that looks like a real credential
// (the privacy membrane's secret detector) is refused: the section is for non-secret test values.
//
//   {"dynamic": {
//     "start": "node server.js",          // argv, split on spaces ("double quotes" group words); no shell
//     "port": 3000,                       // where the app listens inside the container
//     "env": {"NODE_ENV": "test"},        // non-secret test values only
//     "readyPath": "/health",             // optional: the app is ready once this answers (any status)
//     "params": {"id": "1001"},           // values for path parameters (:id, {id}, <id>); others get "1"
//     "auth": {"header": "authorization", "prefix": "Bearer "} | {"cookie": "sid"},
//     "users": [{"name": "a", "token": "test-token-a", "params": {"id": "1001"}},
//               {"name": "b", "token": "test-token-b", "params": {"id": "2002"}}],
//     "fixtures": ["test/seed.sql"]       // owner fixture/seed files; their bytes are in the fixture hash
//   }}
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { detectMembrane } from '../../privacy/phi-seal.js';

export const DAST_CONFIG_FILE = '.chandra-security.json';
export const IMAGE_DIGEST = /^sha256:[a-f0-9]{64}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// names the runtime sets itself; the owner may not override them
const RESERVED_ENV = new Set(['PATH', 'HOME', 'TMPDIR', 'PORT', 'NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH']);
const PARAM_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** The configured Node image (CHANDRA_DAST_IMAGE_NODE). Only an immutable sha256 image id is accepted. */
export function dastImage(env = process.env) {
  const v = String(env.CHANDRA_DAST_IMAGE_NODE || '').trim();
  if (!v) return { ok: false, why: 'CHANDRA_DAST_IMAGE_NODE is not set: name a local Node image by its immutable sha256 image id (docker image inspect --format {{.Id}} node:22-slim)' };
  if (!IMAGE_DIGEST.test(v)) return { ok: false, why: `CHANDRA_DAST_IMAGE_NODE must be an immutable sha256 image id (sha256:<64 hex>), not "${v.slice(0, 80)}": tags can change under you` };
  return { ok: true, image: v };
}

/** Split a start command into argv: words separated by spaces, "double quoted" words kept whole. No shell syntax. */
export function splitStart(cmd) {
  const s = String(cmd ?? '');
  if (!s.trim()) throw err('dynamic.start is empty: say how the app starts, e.g. "node server.js"');
  if (s.length > 400) throw err('dynamic.start is longer than 400 characters');
  if (/[\0\r\n]/.test(s)) throw err('dynamic.start may not contain control characters');
  // no shell runs it, but shell syntax there means the owner expects one: say so instead of passing it as a word
  if (/[|&;<>`$\\]|\(|\)/.test(s.replace(/"[^"]*"/g, ''))) throw err('dynamic.start is run without a shell: pipes, redirects, variables and command chaining are not supported. Name one program and its arguments, e.g. "node server.js"');
  const out = []; let cur = '', quoted = false, inWord = false;
  for (const ch of s) {
    if (ch === '"') { quoted = !quoted; inWord = true; continue; }
    if (!quoted && ch === ' ') { if (inWord) out.push(cur); cur = ''; inWord = false; continue; }
    cur += ch; inWord = true;
  }
  if (quoted) throw err('dynamic.start has an unclosed double quote');
  if (inWord) out.push(cur);
  if (!out.length || out.length > 32) throw err('dynamic.start must name one program and at most 31 arguments');
  return out;
}

const looksSecret = (v) => { try { return detectMembrane(String(v), { only: ['SECRET'] }).length > 0; } catch { return false; } };
const str = (v, what, max = 400) => {
  if (typeof v !== 'string' && typeof v !== 'number') throw err(`${what} must be a string`);
  const s = String(v);
  if (s.length > max || /[\0\r\n]/.test(s)) throw err(`${what} is too long or holds control characters`);
  return s;
};
function params(obj, what) {
  if (obj == null) return {};
  if (typeof obj !== 'object' || Array.isArray(obj)) throw err(`${what} must be an object of name: value`);
  const out = {};
  for (const [k, v] of Object.entries(obj).slice(0, 50)) {
    if (!PARAM_NAME.test(k)) throw err(`${what}: "${k.slice(0, 40)}" is not a parameter name`);
    const s = str(v, `${what}.${k}`, 200);
    if (/[/?#\s]/.test(s)) throw err(`${what}.${k} may not hold "/", "?", "#" or spaces (it fills one path segment)`);
    out[k] = s;
  }
  return out;
}

/**
 * Read and check the `dynamic` section of <root>/.chandra-security.json. Returns { config, fixtureHash } or throws an
 * error with a status (404 no section, 400 a bad value). Fixture files must lie inside the repo.
 */
export function readDynamicConfig(root) {
  const abs = resolve(String(root));
  const file = join(abs, DAST_CONFIG_FILE);
  if (!existsSync(file)) throw err(`${DAST_CONFIG_FILE} is missing: add {"dynamic": {"start": "node server.js", "port": 3000}} to say how the app starts`, 404);
  let j; try { j = JSON.parse(readFileSync(file, 'utf8')); } catch (e) { throw err(`${DAST_CONFIG_FILE} is not valid JSON (${e.message.slice(0, 120)})`); }
  const d = j?.dynamic;
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw err(`${DAST_CONFIG_FILE} has no "dynamic" section: add {"dynamic": {"start": "node server.js", "port": 3000}}`, 404);
  const argv = splitStart(d.start);
  const port = Number(d.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw err('dynamic.port must be a whole number from 1024 to 65535 (the app runs as an unprivileged user)');
  const env = {};
  if (d.env != null) {
    if (typeof d.env !== 'object' || Array.isArray(d.env)) throw err('dynamic.env must be an object of NAME: "value"');
    for (const [k, v] of Object.entries(d.env).slice(0, 64)) {
      if (!ENV_NAME.test(k)) throw err(`dynamic.env: "${k.slice(0, 40)}" is not an environment variable name`);
      if (RESERVED_ENV.has(k.toUpperCase())) throw err(`dynamic.env: ${k} is set by the sandbox and cannot be overridden`);
      const s = str(v, `dynamic.env.${k}`, 1000);
      if (looksSecret(s)) throw err(`dynamic.env.${k} looks like a real credential: the dynamic section holds non-secret TEST values only`);
      env[k] = s;
    }
  }
  const readyPath = d.readyPath == null ? null : str(d.readyPath, 'dynamic.readyPath', 200);
  if (readyPath != null && !readyPath.startsWith('/')) throw err('dynamic.readyPath must start with "/"');
  const auth = { header: 'authorization', prefix: 'Bearer ', cookie: null };
  if (d.auth != null) {
    if (typeof d.auth !== 'object' || Array.isArray(d.auth)) throw err('dynamic.auth must be {"header", "prefix"} or {"cookie"}');
    if (d.auth.cookie != null) { auth.cookie = str(d.auth.cookie, 'dynamic.auth.cookie', 64); if (!/^[A-Za-z0-9_.-]+$/.test(auth.cookie)) throw err('dynamic.auth.cookie is not a cookie name'); }
    if (d.auth.header != null) { auth.header = str(d.auth.header, 'dynamic.auth.header', 64).toLowerCase(); if (!/^[a-z0-9-]+$/.test(auth.header)) throw err('dynamic.auth.header is not a header name'); }
    if (d.auth.prefix != null) auth.prefix = str(d.auth.prefix, 'dynamic.auth.prefix', 32);
  }
  const users = [];
  if (d.users != null) {
    if (!Array.isArray(d.users)) throw err('dynamic.users must be a list of test users');
    for (const [i, u] of d.users.slice(0, 4).entries()) {
      if (!u || typeof u !== 'object') throw err(`dynamic.users[${i}] must be an object`);
      const token = str(u.token, `dynamic.users[${i}].token`, 2000);
      // a test user's token is a credential by nature (often a JWT the fixtures accept), so it is not run through the
      // secret detector; it is sent only to the app inside the sandbox and never stored with the results
      users.push({ name: str(u.name ?? `user${i + 1}`, `dynamic.users[${i}].name`, 40), token, params: params(u.params, `dynamic.users[${i}].params`) });
    }
  }
  const fixtures = [];
  let fixtureBytes = 0;
  if (d.fixtures != null) {
    if (!Array.isArray(d.fixtures)) throw err('dynamic.fixtures must be a list of files in the repo');
    for (const f of d.fixtures.slice(0, 50)) {
      const rel = str(f, 'dynamic.fixtures[]', 300);
      const p = resolve(abs, rel);
      const back = relative(abs, p);
      if (!back || back.startsWith('..') || isAbsolute(back)) throw err(`dynamic.fixtures: ${rel.slice(0, 80)} is outside the repo`);
      if (!existsSync(p) || !statSync(p).isFile()) throw err(`dynamic.fixtures: ${rel.slice(0, 80)} is not a file`);
      if (statSync(p).size > 32 * 1024 * 1024) throw err(`dynamic.fixtures: ${rel.slice(0, 80)} is larger than 32 MiB`);
      fixtureBytes += statSync(p).size;
      if (fixtureBytes > 64 * 1024 * 1024) throw err('dynamic.fixtures: more than 64 MiB of fixture files in all');
      fixtures.push(back.replace(/\\/g, '/'));
    }
  }
  const config = { argv, port, env, readyPath, params: params(d.params, 'dynamic.params'), auth, users, fixtures };
  return { config, fixtureHash: fixtureHashOf(abs, d, fixtures) };
}

/** sha256 over the dynamic section as written (keys sorted) and the bytes of every fixture file it names. */
export function fixtureHashOf(abs, section, fixtures = []) {
  const canon = (v) => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v);
  const h = createHash('sha256').update('chandra-dast-fixtures/1\n').update(JSON.stringify(canon(section)));
  for (const rel of [...fixtures].sort()) h.update(`\n${rel}\n`).update(readFileSync(join(abs, rel)));
  return h.digest('hex');
}
