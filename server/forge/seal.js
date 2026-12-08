// Hidden-suite seal (forge-seal/1). Merkle root over every regular file in the suite, hashed as raw bytes.
//   leaf = sha256(0x00 || utf8(path) || 0x00 || fileSha256 raw 32 bytes)
//   node = sha256(0x01 || left || right); an odd node is promoted unchanged.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const sha = (...bufs) => { const h = crypto.createHash('sha256'); for (const b of bufs) h.update(b); return h.digest(); };

function walk(root, rel = '', out = []) {
  for (const d of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) walk(root, r, out);
    else if (d.isFile()) out.push(r);
    // a symlink, junction, socket, FIFO or device is never sealed: it could point outside the suite or change under it
    else throw new Error(`not a regular file or folder: ${r} (symlinks, junctions and other special entries are refused)`);
  }
  return out;
}

const byBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));

export function sealSuite(rootDir) {
  const files = walk(rootDir).sort(byBytes);
  if (!files.length) throw new Error('empty suite: nothing to seal');
  const leaves = files.map((p) => {
    const bytes = fs.readFileSync(path.join(rootDir, p));
    const digest = sha(bytes);
    return { path: p, sha256: digest.toString('hex'), bytes: bytes.length, _leaf: sha(Buffer.from([0]), Buffer.from(p, 'utf8'), Buffer.from([0]), digest) };
  });
  let level = leaves.map(l => l._leaf);
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      next.push(i + 1 < level.length ? sha(Buffer.from([1]), level[i], level[i + 1]) : level[i]);
    }
    level = next;
  }
  const count = { specs: 0, acceptance: 0, reference: 0 };
  for (const p of files) {
    if (p.startsWith('specs/')) count.specs++;
    else if (p.startsWith('acceptance/')) count.acceptance++;
    else if (p.startsWith('reference/')) count.reference++;
  }
  return {
    root: level[0].toString('hex'),
    leaves: leaves.map(({ path: p, sha256, bytes }) => ({ path: p, sha256, bytes })),
    count,
  };
}

export function checkSeal(rootDir, sealJson) {
  const sealed = sealSuite(rootDir);
  const now = new Map(sealed.leaves.map(l => [l.path, l.sha256]));
  const was = new Map((sealJson.leaves || []).map(l => [l.path, l.sha256]));
  const changed = [], added = [], removed = [];
  for (const [p, h] of now) { if (!was.has(p)) added.push(p); else if (was.get(p) !== h) changed.push(p); }
  for (const p of was.keys()) if (!now.has(p)) removed.push(p);
  const root = sealed.root;
  return { ok: !changed.length && !added.length && !removed.length && (!sealJson.root || sealJson.root === root), changed, added, removed };
}

function listDir(dir) { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } }

export function suiteShape(rootDir) {
  const problems = [];
  const specs = new Set(), tests = new Set(), refs = new Set();
  for (const d of listDir(path.join(rootDir, 'specs'))) {
    if (d.isFile() && !d.name.startsWith('_') && d.name.endsWith('.json')) specs.add(d.name.slice(0, -5));
  }
  for (const d of listDir(path.join(rootDir, 'acceptance'))) {
    if (d.isFile() && !d.name.startsWith('_') && d.name.endsWith('.test.mjs')) tests.add(d.name.slice(0, -9));
  }
  for (const d of listDir(path.join(rootDir, 'reference'))) {
    if (d.isDirectory() && !d.name.startsWith('_')) refs.add(d.name);
  }
  const names = [...new Set([...specs, ...tests, ...refs])].sort(byBytes);
  for (const n of names) {
    if (!specs.has(n)) problems.push(`${n}: missing specs/${n}.json`);
    if (!tests.has(n)) problems.push(`${n}: missing acceptance/${n}.test.mjs`);
    if (!refs.has(n)) problems.push(`${n}: missing reference/${n}/`);
    if (specs.has(n)) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(rootDir, 'specs', `${n}.json`), 'utf8').replace(/^\uFEFF/, ''));
        if (typeof j?.spec !== 'string') problems.push(`${n}: specs/${n}.json has no string "spec"`);
      } catch (e) { problems.push(`${n}: specs/${n}.json does not parse (${e.message})`); }
    }
  }
  return { names, problems };
}
