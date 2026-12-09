// Shared deny list of Chandra's own secret files (red-team r3 V2, 2026-12-07).
//
// The agent workspace (server/agent/workspace.js) is rooted at the repo's PARENT folder, so it includes data/. Its
// name rules refuse .env, id_rsa, *.pem … but not Chandra's own key material: the receipt signing seed, the identity
// private keys and the NOMAD bridge token were readable through workspace.read with no approval. Any tool that lets an
// agent or a caller name a file should also ask isSecretPath(absolutePath) and refuse when it is true.
//
// What counts as secret (in the data folder in use and in the repo's real data folder):
//   keys/**                      the dedicated keys folder (owner-only ACL; see server/key-store.js)
//   receipts/signing-key.json    the pre-2026-12-07 receipt signing seed (migrated into keys/ on first use)
//   fraymus-identity.json, streaming-identity.json, nomad-bridge-token.txt (old and current names)
//   any *identity*.json, *-key.json / *_key.json, *token*.txt, *secret*.json/txt, *.dpapi directly in data/
import { realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DATA_DIR, REAL_DATA_DIR } from './config.js';

export const KEYS_DIR = join(DATA_DIR, 'keys');
const NAMED = new Set(['fraymus-identity.json', 'streaming-identity.json', 'nomad-bridge-token.txt', 'signing-key.json', 'receipt-signing-key.json']);
// was /(?:identity[^\\/]*\.json|[-_]key\.json|token[^\\/]*\.txt|secret[^\\/]*\.(?:json|txt)|\.dpapi)$/i: quadratic on a
// name like "identityidentity…" (CodeQL polynomial-redos). Same rule with endsWith / includes (name is a basename).
const secretName = raw => {
  const n = String(raw).toLowerCase();
  if (n.includes('/') || n.includes('\\')) return false;
  if (n.endsWith('.dpapi') || n.endsWith('-key.json') || n.endsWith('_key.json')) return true;
  const stem = (ext) => (n.endsWith(ext) ? n.slice(0, -ext.length) : null);
  const json = stem('.json'), txt = stem('.txt');
  if (json != null && (json.includes('identity') || json.includes('secret'))) return true;
  if (txt != null && (txt.includes('token') || txt.includes('secret'))) return true;
  return false;
};
const win = process.platform === 'win32';
const norm = p => (win ? p.toLowerCase() : p);
const real = p => { try { return realpathSync.native(p); } catch { return p; } };

function roots() {
  const out = new Set();
  for (const r of [DATA_DIR, REAL_DATA_DIR]) { out.add(resolve(r)); out.add(real(resolve(r))); }
  return [...out];
}

/** True when an absolute path is (or is inside) one of Chandra's secret files or the keys folder. */
export function isSecretPath(p) {
  if (typeof p !== 'string' || !p) return false;
  const abs = resolve(p);
  const candidates = new Set([abs, real(abs)]);
  for (const c of candidates) {
    for (const root of roots()) {
      const rel = relative(norm(root), norm(c));
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
      const parts = rel.split(sep).filter(Boolean);
      if (parts[0] === 'keys') return true;
      const name = basename(c).toLowerCase();
      if (NAMED.has(name)) return true;
      if (secretName(name)) return true;
    }
  }
  return false;
}
