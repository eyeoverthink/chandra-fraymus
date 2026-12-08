// The local operator secret and the sandboxed-run window (red-team r5 R5-1, 2026-12-07).
//
// Before: a loopback request with no token, no Origin and no proxy headers was the operator, with the admin scope. The
// app builder runs model-written tests under `node --permission --allow-net` (Node's --allow-net is all-or-nothing and
// the apps' own tests listen on a port), so such a test could POST http://127.0.0.1:8787/api/mcp/import and spawn any
// command on the host.
//
// Now an unauthenticated loopback ADMIN write passes only when
//   - it comes from Chandra's own page in a browser (Sec-Fetch-Site: same-origin, no opaque origin), or
//   - it carries this boot's operator secret in the X-Chandra-Operator header (local CLI tooling).
// The secret is random per boot, held in memory and written owner-only to data/keys/operator-secret.txt (the keys
// folder: denied to every agent file tool and outside the --allow-fs-read of a sandboxed test). Read and run scope
// stay open on loopback as before.
//
// Sec-Fetch-Site is a header any non-browser client can set, so the browser path alone does not stop a hostile test.
// While a sandboxed child runs (beginSandboxedRun … end), the browser path is suspended: admin writes without a token
// then need the operator secret. The window lasts as long as the child (it is killed at its timeout).
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const OPERATOR_HEADER = 'x-chandra-operator';
export const OPERATOR_SECRET_FILE = 'operator-secret.txt';
export const OPERATOR_ENV = 'CHANDRA_OPERATOR_SECRET';
/** Env marker set on every child the app builder starts; such a child is never given the operator secret. */
export const SANDBOX_ENV_MARKER = 'CHANDRA_SANDBOXED_CHILD';

let secret = null;
const sha = s => createHash('sha256').update(String(s)).digest();

/** This boot's operator secret (made on first use; in memory only until writeOperatorSecretFile). */
export function operatorSecret() {
  if (!secret) secret = randomBytes(32).toString('base64url');
  return secret;
}

/** Write the secret to data/keys/operator-secret.txt (owner-only ACL, via key-store). Called once at boot. */
export async function writeOperatorSecretFile() {
  const { writeSecretFile } = await import('./key-store.js');
  return writeSecretFile(OPERATOR_SECRET_FILE, `${operatorSecret()}\n`);
}

/** Constant-time check of a presented secret against this boot's (false when none was made yet). */
export function operatorSecretMatches(given) {
  if (!secret || typeof given !== 'string' || !given.trim()) return false;
  return timingSafeEqual(sha(given.trim()), sha(secret));
}

/**
 * For local CLI tooling: the secret from CHANDRA_OPERATOR_SECRET, else from <dataDir>/keys/operator-secret.txt.
 * Returns null when neither is there (the server has not booted, or this user cannot read the keys folder).
 */
export function readOperatorSecret({ dataDir = null, env = process.env } = {}) {
  if (env[OPERATOR_ENV]) return String(env[OPERATOR_ENV]).trim();
  const dir = dataDir || env.CHANDRA_DATA_DIR || join(process.cwd(), 'data');
  const file = join(dir, 'keys', OPERATOR_SECRET_FILE);
  try { return existsSync(file) ? readFileSync(file, 'utf8').trim() || null : null; } catch { return null; }
}

/** Headers a local CLI script adds to its admin writes ({} when no secret is readable). */
export function operatorHeaders(opts) {
  const s = readOperatorSecret(opts);
  return s ? { 'X-Chandra-Operator': s } : {};
}

let sandboxed = 0;
/** Mark a sandboxed child as running; call the returned function (once) when it has exited. */
export function beginSandboxedRun() {
  sandboxed++;
  let done = false;
  return () => { if (!done) { done = true; sandboxed = Math.max(0, sandboxed - 1); } };
}
export const sandboxedRunsActive = () => sandboxed;

/** Env for a sandboxed child: the marker on, and no operator secret or API token even if the caller passed one. */
export function sandboxChildEnv(env = {}) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!/^(CHANDRA_OPERATOR_SECRET|CHANDRA_API_TOKEN|MCP_ADMIN_TOKEN|CHANDRA_EXTENSION_KEY)$/i.test(k)) out[k] = v;
  return { ...out, [SANDBOX_ENV_MARKER]: '1' };
}
