import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, realpathSync } from 'node:fs';
import { join, basename, resolve, relative, isAbsolute, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { DATA_DIR } from '../config.js';
import { isSecretPath } from '../secret-paths.js';

const BACKUP_DIR = join(DATA_DIR, 'plasmid-backups');

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function encode2BitDNA(buf) {
  const bases = ['A', 'C', 'G', 'T'];
  let strand = '';
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    strand += bases[(b >> 6) & 3];
    strand += bases[(b >> 4) & 3];
    strand += bases[(b >> 2) & 3];
    strand += bases[b & 3];
  }
  return strand;
}

function decode2BitDNA(strand) {
  const baseMap = { A: 0, C: 1, G: 2, T: 3 };
  const bytes = [];
  for (let i = 0; i + 3 < strand.length; i += 4) {
    const b = ((baseMap[strand[i]] || 0) << 6)
            | ((baseMap[strand[i+1]] || 0) << 4)
            | ((baseMap[strand[i+2]] || 0) << 2)
            | (baseMap[strand[i+3]] || 0);
    bytes.push(b);
  }
  return Buffer.from(bytes);
}

// Red-team r5 R5-4 (2026-12-07): backup packed ANY path (data/keys, ~/.ssh, C:\Windows\win.ini) and returned each file's
// size and SHA-256 — an existence/size/content oracle on a 'run'-scope route. Now the routes are admin scope and only
// files under these roots are packed: the database and integrity manifest at the top of the data folder, and data
// subfolders that hold the owner's work. Never data/keys or any other secret file (isSecretPath), checked on the real
// path so a junction or symlink cannot point a root elsewhere. Refused paths are reported with no size or hash.
const BACKUP_FILES = ['chandra.db', 'integrity-manifest.json'];
const BACKUP_SUBDIRS = ['agents', 'assets', 'audits', 'carbon', 'creations', 'ledger', 'media', 'memory-gold', 'music', 'perspective-plasmids', 'remembered', 'site-cms', 'site-drafts', 'sites', 'skills'];
const MAX_BACKUP_BYTES = 50 * 1024 * 1024;
const fold = p => (process.platform === 'win32' ? p.toLowerCase() : p);
const realOr = p => { try { return realpathSync.native(p); } catch { return p; } };

/** True when p is one of the backup roots' files: data/<BACKUP_FILES> or a file under data/<BACKUP_SUBDIRS>/. */
function inBackupRoots(p) {
  for (const root of new Set([resolve(DATA_DIR), realOr(resolve(DATA_DIR))])) {
    const rel = relative(fold(root), fold(p));
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
    const parts = rel.split(sep).filter(Boolean);
    if ((parts.length === 1 && BACKUP_FILES.includes(fold(parts[0]))) || (parts.length > 1 && BACKUP_SUBDIRS.includes(fold(parts[0])))) return true;
  }
  return false;
}
const OUTSIDE = `outside the backup roots (data/${BACKUP_FILES.join(', data/')}, data/{${BACKUP_SUBDIRS.join(',')}}/…)`;
const SECRET = 'secret files are never backed up';

/** null when path `p` may be backed up, else why not. The root check runs before any file-system lookup (no oracle). */
export function backupPathProblem(p) {
  if (typeof p !== 'string' || !p.trim()) return 'not a path';
  const abs = resolve(p);
  if (isSecretPath(abs)) return SECRET;
  if (!inBackupRoots(abs)) return OUTSIDE;
  if (!existsSync(abs)) return 'not found';
  const real = realOr(abs);
  if (isSecretPath(real)) return SECRET;
  if (!inBackupRoots(real)) return 'links out of the backup roots';
  if (!statSync(real).isFile()) return 'not a file';
  return null;
}

export function createPlasmidBackup(filePaths, metadata = {}) {
  mkdirSync(BACKUP_DIR, { recursive: true });

  const entries = [], refused = [];
  for (const fp of filePaths) {
    const why = backupPathProblem(fp);
    if (why) { refused.push({ path: String(fp).slice(0, 300), reason: why }); continue; }
    const absPath = resolve(fp);
    const stat = statSync(absPath);
    if (stat.size > MAX_BACKUP_BYTES) { refused.push({ path: absPath, reason: 'larger than 50 MB' }); continue; }
    const data = readFileSync(absPath);
    const b64 = data.toString('base64');
    const hash = sha256(data);
    entries.push({
      path: absPath,
      name: basename(absPath),
      size: stat.size,
      hash,
      data_b64: b64,
    });
  }

  if (entries.length === 0) {
    return { error: 'No valid files to back up', refused };
  }

  const payload = JSON.stringify({
    magic: 'CHANDRA-PLASMID',
    version: 1,
    created_at: Date.now(),
    metadata: {
      source: 'chandra-fraymus',
      reason: metadata.reason || 'scheduled backup',
      ...metadata,
    },
    entries: entries.map(e => ({
      path: e.path,
      name: e.name,
      size: e.size,
      hash: e.hash,
      data_b64: e.data_b64,
    })),
  });

  const payloadBuf = Buffer.from(payload, 'utf-8');
  const payloadHash = sha256(payloadBuf);

  const dnaPreamble = `FRAY|PLASMID|v1|gen=${Date.now()}|sha=${payloadHash.slice(0, 16)}|files=${entries.length}|`;
  const dnaStrand = encode2BitDNA(payloadBuf);

  const fullPlasmid = dnaPreamble + '\n' + dnaStrand + '\n' + `SEAL|${payloadHash}`;

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const plasmidFile = join(BACKUP_DIR, `chandra-${timestamp}.plasmid.dna`);
  writeFileSync(plasmidFile, fullPlasmid);

  return {
    file: plasmidFile,
    files_packed: entries.length,
    total_bytes: entries.reduce((s, e) => s + e.size, 0),
    payload_hash: payloadHash,
    strand_length: dnaStrand.length,
    entries: entries.map(e => ({ path: e.path, name: e.name, size: e.size, hash: e.hash })),
    refused,
  };
}

/** A plasmid file to read must be one of ours: inside data/plasmid-backups (r5 R5-4: restore/verify took any path). */
export function plasmidFileProblem(p) {
  if (typeof p !== 'string' || !p.trim()) return 'path required';
  const lexRoot = resolve(BACKUP_DIR), abs = resolve(lexRoot, p);
  const inside = (root, c) => { const rel = relative(fold(root), fold(c)); return !!rel && !rel.startsWith('..') && !isAbsolute(rel); };
  if (!inside(lexRoot, abs)) return 'plasmid files are read from data/plasmid-backups only';
  if (!/\.plasmid\.dna$/i.test(abs)) return 'not a .plasmid.dna file';
  if (existsSync(abs) && !inside(realOr(lexRoot), realOr(abs))) return 'plasmid files are read from data/plasmid-backups only';
  return null;
}

export function restorePlasmidBackup(plasmidPath, opts = {}) {
  const bad = plasmidFileProblem(plasmidPath);
  if (bad) return { error: bad };
  plasmidPath = resolve(BACKUP_DIR, plasmidPath);
  if (!existsSync(plasmidPath)) {
    return { error: 'Plasmid file not found' };
  }

  const raw = readFileSync(plasmidPath, 'utf-8');
  const lines = raw.split('\n');

  if (lines.length < 3 || !lines[0].startsWith('FRAY|PLASMID|')) {
    return { error: 'Invalid plasmid format' };
  }

  const preamble = lines[0];
  const dnaStrand = lines.slice(1, -1).join('');
  const sealLine = lines[lines.length - 1];

  const expectedHash = sealLine.replace('SEAL|', '');
  const decoded = decode2BitDNA(dnaStrand);
  const actualHash = sha256(decoded);

  if (actualHash !== expectedHash) {
    return {
      error: 'Plasmid integrity check failed',
      expected: expectedHash,
      actual: actualHash,
    };
  }

  let payload;
  try {
    payload = JSON.parse(decoded.toString('utf-8'));
  } catch (e) {
    return { error: 'Plasmid payload decode failed: ' + e.message };
  }

  if (payload.magic !== 'CHANDRA-PLASMID') {
    return { error: 'Wrong plasmid magic: ' + payload.magic };
  }

  const restored = [];
  const skipped = [];

  for (const entry of payload.entries) {
    // r5 R5-4: a restore writes only back into the backup roots, never a secret file or a path outside data/
    if (typeof entry.path !== 'string' || isSecretPath(resolve(entry.path)) || !inBackupRoots(resolve(entry.path))) {
      skipped.push({ path: String(entry.path).slice(0, 300), reason: 'outside the backup roots' });
      continue;
    }
    const data = Buffer.from(entry.data_b64, 'base64');
    const hash = sha256(data);
    if (hash !== entry.hash) {
      skipped.push({ path: entry.path, reason: 'hash mismatch within plasmid' });
      continue;
    }

    if (existsSync(entry.path) && !opts.force) {
      const currentHash = sha256(readFileSync(entry.path));
      if (currentHash === entry.hash) {
        skipped.push({ path: entry.path, reason: 'already intact' });
        continue;
      }
    }

    try {
      const dir = join(entry.path, '..');
      mkdirSync(dir, { recursive: true });
      writeFileSync(entry.path, data);
      restored.push({ path: entry.path, size: data.length, hash });
    } catch (e) {
      skipped.push({ path: entry.path, reason: e.message });
    }
  }

  return {
    plasmid_version: payload.version,
    created_at: payload.created_at,
    metadata: payload.metadata,
    total_entries: payload.entries.length,
    restored: restored.length,
    skipped: skipped.length,
    restored_files: restored,
    skipped_files: skipped,
  };
}

export function listPlasmidBackups() {
  mkdirSync(BACKUP_DIR, { recursive: true });
  const files = readdirSync(BACKUP_DIR)
    .filter(f => f.endsWith('.plasmid.dna'))
    .sort()
    .reverse();

  return files.map(f => {
    const full = join(BACKUP_DIR, f);
    const stat = statSync(full);
    const firstLine = readFileSync(full, 'utf-8').split('\n')[0];
    const filesMatch = firstLine.match(/files=(\d+)/);
    return {
      file: f,
      path: full,
      size: stat.size,
      modified: stat.mtimeMs,
      files_packed: filesMatch ? parseInt(filesMatch[1]) : 0,
    };
  });
}

export function verifyPlasmid(plasmidPath) {
  const bad = plasmidFileProblem(plasmidPath);
  if (bad) return { valid: false, error: bad };
  plasmidPath = resolve(BACKUP_DIR, plasmidPath);
  if (!existsSync(plasmidPath)) return { valid: false, error: 'File not found' };
  const raw = readFileSync(plasmidPath, 'utf-8');
  const lines = raw.split('\n');
  if (lines.length < 3 || !lines[0].startsWith('FRAY|PLASMID|')) {
    return { valid: false, error: 'Invalid format' };
  }
  const dnaStrand = lines.slice(1, -1).join('');
  const sealLine = lines[lines.length - 1];
  const expectedHash = sealLine.replace('SEAL|', '');
  const decoded = decode2BitDNA(dnaStrand);
  const actualHash = sha256(decoded);

  const positive = actualHash === expectedHash;

  const tamperedStrand = dnaStrand.slice(0, -4) + 'AAAA';
  const tamperedDecoded = decode2BitDNA(tamperedStrand);
  const tamperedHash = sha256(tamperedDecoded);
  const negative = tamperedHash !== expectedHash;

  return {
    valid: positive,
    positive_control: { pass: positive, hash: actualHash, expected: expectedHash },
    negative_control: { pass: negative, tampered_hash: tamperedHash },
    verdict: positive && negative
      ? 'PROVEN: intact plasmid passes, tampered plasmid fails'
      : positive ? 'PARTIAL: passes but negative control inconclusive'
      : 'DENIED: plasmid integrity compromised'
  };
}

export function installPlasmidRoutes(app) {
  app.get('/api/integrity/plasmid/list', (_req, res) => {
    res.json(listPlasmidBackups());
  });

  app.post('/api/integrity/plasmid/backup', (req, res) => {
    const { paths, metadata } = req.body || {};
    if (!Array.isArray(paths) || paths.length === 0) {
      return res.status(400).json({ error: 'paths array required' });
    }
    try {
      res.json(createPlasmidBackup(paths, metadata || {}));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/integrity/plasmid/restore', (req, res) => {
    const { path: plasmidPath, force } = req.body || {};
    if (!plasmidPath) return res.status(400).json({ error: 'path required' });
    try {
      res.json(restorePlasmidBackup(plasmidPath, { force: !!force }));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/integrity/plasmid/verify', (req, res) => {
    const { path: plasmidPath } = req.body || {};
    if (!plasmidPath) return res.status(400).json({ error: 'path required' });
    try {
      res.json(verifyPlasmid(plasmidPath));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/integrity/plasmid/auto-backup', (_req, res) => {
    const critical = [];
    const dbPath = join(DATA_DIR, 'chandra.db');
    // r5 R5-4: the identity private key (data/keys) is no longer copied into a plain plasmid file
    const manifestPath = join(DATA_DIR, 'integrity-manifest.json');
    if (existsSync(dbPath)) critical.push(dbPath);
    if (existsSync(manifestPath)) critical.push(manifestPath);
    try {
      res.json(createPlasmidBackup(critical, { reason: 'auto-backup of critical files' }));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
}
