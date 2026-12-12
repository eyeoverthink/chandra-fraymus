// Sandboxed dynamic verification (DAST), part 4: the repo copy, as a tar stream for `docker cp -` (2026-12-12).
//
// The host repo is never mounted: a copy is streamed into a fresh Docker volume, which the app's container then mounts
// read-only. The copy leaves out what could carry host secrets or does not belong in a test run: .git, .env files (but
// .env.example / .sample / .template), private keys, .npmrc / .netrc / .pypirc, .ssh / .aws / .docker / .gnupg
// folders, and every symbolic link (a link could point anywhere on the host). Entries are sorted, owned by root, mode
// 0644 / 0755 and dated 0, so the sha256 of the stream (`treeHash`) depends only on paths and contents.
import { createReadStream } from 'node:fs';
import { readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

export const MAX_FILES = 300_000;
export const MAX_BYTES = 2 * 1024 * 1024 * 1024;
const SKIP_DIR = new Set(['.git', '.hg', '.svn', '.ssh', '.aws', '.docker', '.gnupg', '.azure', '.kube', '.config']);
const SECRET_FILE = /^(?:\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|.*\.(?:pem|key|p12|pfx|jks|keystore))$/i;
const isEnvFile = (name) => /^\.env(?:\..+)?$/i.test(name) && !/\.(?:example|sample|template|dist)$/i.test(name);

/** Is this name left out of the copy? (exported for tests) */
export function skipped(name, isDir) {
  if (isDir) return SKIP_DIR.has(name);
  return isEnvFile(name) || SECRET_FILE.test(name);
}

/** Walk `root` (async: a big node_modules never blocks the server): { files, dirs, left, bytes }, sorted. Throws past the caps. */
export async function listTree(root) {
  const files = [], dirs = [], left = { secrets: 0, links: 0, other: 0 };
  let bytes = 0;
  const walk = async (abs, rel) => {
    for (const name of (await readdir(abs)).sort()) {
      const a = join(abs, name), r = rel ? `${rel}/${name}` : name;
      let st; try { st = await lstat(a); } catch { left.other++; continue; }
      if (st.isSymbolicLink()) { left.links++; continue; }
      if (st.isDirectory()) { if (skipped(name, true)) { left.secrets++; continue; } dirs.push(r); await walk(a, r); continue; }
      if (!st.isFile()) { left.other++; continue; }
      if (skipped(name, false)) { left.secrets++; continue; }
      files.push({ rel: r, abs: a, size: st.size });
      bytes += st.size;
      if (files.length > MAX_FILES) throw Object.assign(new Error(`the repo has more than ${MAX_FILES} files: too large to copy into the sandbox`), { status: 413 });
      if (bytes > MAX_BYTES) throw Object.assign(new Error('the repo is larger than 2 GiB: too large to copy into the sandbox'), { status: 413 });
    }
  };
  await walk(root, '');
  return { files, dirs, left, bytes };
}

function octal(n, width) { return n.toString(8).padStart(width - 1, '0') + '\0'; }
function header(name, size, type) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'utf8');
  h.write(octal(type === '5' ? 0o755 : 0o644, 8), 100, 'ascii');
  h.write(octal(0, 8), 108, 'ascii'); h.write(octal(0, 8), 116, 'ascii');
  h.write(octal(size, 12), 124, 'ascii'); h.write(octal(0, 12), 136, 'ascii');
  h.write('        ', 148, 'ascii');
  h.write(type, 156, 'ascii');
  h.write('ustar\0', 257, 'ascii'); h.write('00', 263, 'ascii');
  let sum = 0; for (const b of h) sum += b;
  h.write(octal(sum, 7) + ' ', 148, 'ascii');
  return h;
}
const pad = (n) => Buffer.alloc((512 - (n % 512)) % 512);
/** A PAX extended header carrying a long path, then the entry's own header with a short placeholder name. */
function entryHeaders(name, size, type) {
  if (Buffer.byteLength(name) <= 99) return [header(name, size, type)];
  const rec = (k, v) => { const body = ` ${k}=${v}\n`; const b = Buffer.byteLength(body); let len = b + 1; while (String(len).length + b !== len) len = String(len).length + b; return `${len}${body}`; };
  const pax = Buffer.from(rec('path', name), 'utf8');
  const short = 'PaxHeader/' + createHash('sha256').update(name).digest('hex').slice(0, 40);
  return [header(short, pax.length, 'x'), pax, pad(pax.length), header(short.slice(10), size, type)];
}

/** Yield the tar stream of a listed tree (directories first, then files), ending with two zero blocks. */
export async function* tarStream(tree) {
  for (const d of tree.dirs) yield* entryHeaders(d + '/', 0, '5');
  for (const f of tree.files) {
    yield* entryHeaders(f.rel, f.size, '0');
    let got = 0;
    for await (const chunk of createReadStream(f.abs, { highWaterMark: 256 * 1024 })) {
      const part = got + chunk.length > f.size ? chunk.subarray(0, f.size - got) : chunk;   // a file that grew mid-copy
      got += part.length; yield part;
      if (got >= f.size) break;
    }
    if (got < f.size) yield Buffer.alloc(f.size - got);                                   // a file that shrank mid-copy
    yield pad(f.size);
  }
  yield Buffer.alloc(1024);
}

/** Write the tar of `tree` into a writable (a child's stdin), honouring back-pressure; resolves to the stream sha256. */
export async function pipeTar(tree, writable) {
  const h = createHash('sha256');
  for await (const chunk of tarStream(tree)) {
    h.update(chunk);
    if (!writable.write(chunk)) await new Promise((res, rej) => { const off = () => { writable.off('drain', ok); writable.off('error', bad); writable.off('close', ok); }; const ok = () => { off(); res(); }; const bad = (e) => { off(); rej(e); }; writable.once('drain', ok); writable.once('error', bad); writable.once('close', ok); });
    if (writable.destroyed) throw Object.assign(new Error('the copy into the sandbox stopped early'), { code: 'dast_copy_failed' });
  }
  await new Promise(res => writable.end(res));
  return h.digest('hex');
}
