// Pure pieces of the bake-off (bakeoff.mjs): node built-ins only, never server/db.js, so tests and the script import it freely.
import fs from 'node:fs';
import path from 'node:path';

// fraymus-home's Ollama (Tailscale). The bake-off sends hidden specs to this machine and no other.
export const HOME_OLLAMA_DEFAULT = 'http://100.99.98.101:11434';
// same model, slots, keep and window app-bench uses when MODEL_HOSTS is unset (scripts/app-bench.mjs)
const HOME_ENTRY_OPTS = 'slots=1|keep=10m|ctx=16384';
const HOME_DEFAULT_MODEL = 'qwen3:14b';

/** A private IPv4 literal (10/8, 172.16/12, 192.168/16) or Tailscale's 100.64/10, or a *.ts.net name. Loopback is this PC: no. */
export function isPrivateOrTailscale(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/.test(h)) return true;
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = m.slice(1, 3).map(Number);
  if (m.slice(1).some(x => Number(x) > 255)) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

/** fraymus-home's Ollama URL: CHANDRA_HOME_OLLAMA when set (it must be http(s) on a private or Tailscale address), else the constant. */
export function homeOllama(env = process.env) {
  const raw = env.CHANDRA_HOME_OLLAMA;
  if (!raw) return HOME_OLLAMA_DEFAULT;
  let u;
  try { u = new URL(raw); } catch { throw new Error(`CHANDRA_HOME_OLLAMA ${JSON.stringify(raw)} is not a URL`); }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || !isPrivateOrTailscale(u.hostname)) {
    throw new Error(`CHANDRA_HOME_OLLAMA ${JSON.stringify(raw)} is not an http(s) address on a private or Tailscale network`);
  }
  return u.origin;
}

/** The only MODEL_HOSTS app-bench gets from the bake-off: fraymus-home alone. */
export const homeModelHosts = homeUrl => `home=${HOME_DEFAULT_MODEL}@${homeUrl}|${HOME_ENTRY_OPTS}`;

const hostnameOf = s => { try { return new URL(String(s).includes('://') ? s : `http://${s}`).hostname.toLowerCase(); } catch { return null; } };

/**
 * The operator's own MODEL_HOSTS, if any, may only name fraymus-home: every entry that is `local` (this PC), unparsable or on
 * another machine is returned. An empty list means the environment is fine (or MODEL_HOSTS is unset).
 */
export function foreignModelHosts(spec, homeUrl) {
  const home = hostnameOf(homeUrl);
  const bad = [];
  for (const part of String(spec || '').split(',').map(s => s.trim()).filter(Boolean)) {
    const main = part.split('|')[0].trim();
    const at = main.lastIndexOf('@');
    if (main === 'local' || at < 0) { bad.push(part); continue; }
    if (hostnameOf(main.slice(at + 1).trim()) !== home) bad.push(part);
  }
  return bad;
}

/** Hosts in a row's hostsSeen (app-bench, host:port per model call) that are not fraymus-home. Missing hostsSeen: none known. */
export function offHostsOf(row, homeUrl) {
  const home = hostnameOf(homeUrl);
  return [...new Set((Array.isArray(row?.hostsSeen) ? row.hostsSeen : []).filter(h => hostnameOf(h) !== home))];
}

/** Rows with offHost set (true when any call was served by another machine) and the off-home hosts seen across them. */
export function markOffHost(rows, homeUrl) {
  const hosts = new Set();
  const out = (rows || []).map(r => {
    const off = offHostsOf(r, homeUrl);
    off.forEach(h => hosts.add(h));
    return off.length ? { ...r, offHost: true } : r;
  });
  return { rows: out, offHosts: [...hosts].sort() };
}

/**
 * The bench's working copy of the sealed suite: exactly specs/ and acceptance/ (reference/ and anything else stay behind),
 * so app-bench's runs/ and the agents' workspaces never land in the sealed folder. dest must not exist yet.
 */
export const BENCH_COPY_DIRS = ['specs', 'acceptance'];
export function copyBenchSuite(hidden, dest) {
  if (fs.existsSync(dest)) throw new Error(`bench copy ${dest} already exists`);
  for (const d of BENCH_COPY_DIRS) {
    const src = path.join(hidden, d);
    if (!fs.statSync(src, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`the suite has no ${d}/ folder`);
  }
  fs.mkdirSync(dest, { recursive: true });
  for (const d of BENCH_COPY_DIRS) fs.cpSync(path.join(hidden, d), path.join(dest, d), { recursive: true, errorOnExist: true, force: false, dereference: false });
  return dest;
}

/** Unique, order kept. */
export const dedupe = list => [...new Set(list)];
