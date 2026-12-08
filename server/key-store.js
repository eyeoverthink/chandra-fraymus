// Where Chandra keeps its own secret key material (red-team r3 V2, 2026-12-07).
//
// Before: the receipt signing seed (data/receipts/signing-key.json) and the identity private keys sat in data/ with the
// folder's inherited ACL — BUILTIN\Users could read them, Authenticated Users could modify them (mode 0o600 means
// nothing on Windows) — and the agent's workspace.read could open them with no approval.
//
// Now:
//   - everything lives in data/keys/, which server/secret-paths.js denies to every agent file tool;
//   - on Windows the folder's ACL is replaced by one entry: the current user (by SID), full control, inherited by the
//     files in it (icacls, argv only, through safe-exec). Elsewhere the folder is 0700 and files 0600;
//   - a seed is additionally wrapped with DPAPI (CurrentUser scope) on Windows, by a constant PowerShell script that
//     gets the bytes as base64 on stdin. Another Windows account, or a copy of the file on another machine, cannot
//     unwrap it. CHANDRA_KEY_DPAPI=0 turns the wrap off (the ACL stays).
// Existing keys are migrated in place (same bytes, new home), never regenerated: receipts signed before still verify.
import { chmodSync, existsSync, mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, readFileSync, rmSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { KEYS_DIR } from './secret-paths.js';
import { runFileSync, runPowerShellSync } from './safe-exec.js';

export { KEYS_DIR };
const WIN = process.platform === 'win32';
const SYS32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32');

let sid;
/** The current Windows user's SID (S-1-5-…), from whoami.exe. */
export function currentUserSid() {
  if (sid !== undefined) return sid;
  try {
    const out = runFileSync(join(SYS32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { timeout: 15_000 });
    sid = (out.match(/"(S-1-[0-9-]+)"/) || [])[1] || null;
  } catch { sid = null; }
  return sid;
}

/** Replace a path's ACL with one entry: the current user, full control (inherited by children for a folder). */
export function restrictToOwner(p, { directory = false } = {}) {
  if (!WIN) { chmodSync(p, directory ? 0o700 : 0o600); return { ok: true, mode: directory ? '0700' : '0600' }; }
  const s = currentUserSid();
  if (!s) return { ok: false, error: 'could not read the current user SID' };
  try {
    runFileSync(join(SYS32, 'icacls.exe'), [p, '/inheritance:r', '/grant:r', `*${s}:${directory ? '(OI)(CI)F' : 'F'}`], { timeout: 15_000 });
    return { ok: true, sid: s };
  } catch (e) { return { ok: false, error: String(e.stderr || e.message).trim().slice(0, 200) }; }
}

/** The ACL entries of a path as icacls prints them (Windows), for checks and tests. */
export function describeAcl(p) {
  if (!WIN) return null;
  return runFileSync(join(SYS32, 'icacls.exe'), [p], { timeout: 15_000 });
}

let dirReady = false;
/** Create data/keys with its owner-only ACL (once per process). */
export function ensureKeysDir() {
  if (dirReady && existsSync(KEYS_DIR)) return KEYS_DIR;
  mkdirSync(KEYS_DIR, { recursive: true });
  const r = restrictToOwner(KEYS_DIR, { directory: true });
  if (!r.ok) console.error(`[keys] could not restrict ${KEYS_DIR} to its owner: ${r.error}`);
  dirReady = true;
  return KEYS_DIR;
}

/** Write a secret file into data/keys: new file, owner-only, fsynced, then renamed into place. */
export function writeSecretFile(name, content) {
  ensureKeysDir();
  const file = join(KEYS_DIR, name), tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  const fd = openSync(tmp, 'wx', 0o600);
  try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
  const r = restrictToOwner(tmp);
  if (!r.ok) console.error(`[keys] could not restrict ${name} to its owner: ${r.error}`);
  renameSync(tmp, file);
  return file;
}

/** Overwrite then delete a file that held a secret (best effort on SSD/NTFS; the key itself is not rotated). */
export function shredFile(p) {
  try { const n = readFileSync(p).length; writeFileSync(p, Buffer.alloc(n)); } catch {}
  rmSync(p, { force: true });
}

// Constant script: caller bytes only arrive as $in.data (base64). Writes the result as base64 to stdout.
const DPAPI_PS = 'Add-Type -AssemblyName System.Security; '
  + '$b = [Convert]::FromBase64String([string]$in.data); '
  + '$x = [Text.Encoding]::UTF8.GetBytes("chandra-fraymus key-store v1"); '
  + '$s = [Security.Cryptography.DataProtectionScope]::CurrentUser; '
  + 'if ($in.op -eq "protect") { $o = [Security.Cryptography.ProtectedData]::Protect($b, $x, $s) } '
  + 'elseif ($in.op -eq "unprotect") { $o = [Security.Cryptography.ProtectedData]::Unprotect($b, $x, $s) } '
  + 'else { throw "bad op" }; '
  + '[Console]::Out.Write([Convert]::ToBase64String($o))';

const dpapiWanted = () => WIN && process.env.CHANDRA_KEY_DPAPI !== '0';
function dpapi(op, buf) {
  const out = runPowerShellSync(DPAPI_PS, { op, data: Buffer.from(buf).toString('base64') }, { timeout: 30_000 });
  const b = Buffer.from(String(out).trim(), 'base64');
  if (!b.length) throw new Error(`DPAPI ${op} returned nothing`);
  return b;
}

/** Wrap secret bytes for storage: DPAPI (CurrentUser) on Windows, else plain hex in the owner-only file. */
export function sealSecret(buf, { dpapiImpl = dpapi } = {}) {   // dpapiImpl: tests stand in a failing DPAPI
  if (dpapiWanted()) {
    try {
      const data = dpapiImpl('protect', buf);
      if (!dpapiImpl('unprotect', data).equals(Buffer.from(buf))) throw new Error('DPAPI round trip mismatch');
      return { protection: 'dpapi-currentuser', data: data.toString('base64') };
    } catch (e) {
      // red-team r4 V-9 (2026-12-07): a DPAPI failure used to fall back to plain hex silently. Now the key is not
      // written at all unless the operator said plain keys are acceptable (CHANDRA_ALLOW_PLAIN_KEYS=1).
      const why = e.message.split('\n')[0];
      if (process.env.CHANDRA_ALLOW_PLAIN_KEYS !== '1') {
        console.error(`[keys] *** DPAPI FAILED (${why}). REFUSING TO WRITE THE KEY IN PLAIN FORM. Fix DPAPI, or set CHANDRA_ALLOW_PLAIN_KEYS=1 to accept owner-ACL-only storage. ***`);
        throw new Error(`DPAPI failed and plain key storage is not allowed (set CHANDRA_ALLOW_PLAIN_KEYS=1 to allow it): ${why}`);
      }
      console.error(`[keys] *** DPAPI FAILED (${why}); CHANDRA_ALLOW_PLAIN_KEYS=1, so the key is stored as PLAIN HEX under the owner-only ACL only ***`);
    }
  }
  return { protection: 'acl', hex: Buffer.from(buf).toString('hex') };
}

/** Unwrap what sealSecret produced. */
export function unsealSecret(sealed) {
  if (!sealed || typeof sealed !== 'object') throw new Error('no sealed secret');
  if (sealed.protection === 'dpapi-currentuser') return dpapi('unprotect', Buffer.from(sealed.data, 'base64'));
  if (sealed.protection === 'acl' && /^[0-9a-f]+$/i.test(sealed.hex || '')) return Buffer.from(sealed.hex, 'hex');
  throw new Error(`unknown secret protection ${sealed.protection}`);
}

/**
 * Move a legacy secret file (e.g. data/fraymus-identity.json) into data/keys/<name> unchanged, then delete the old
 * one. Returns the new path. Does nothing when the new file already exists or there is no legacy file.
 */
export function migrateLegacyFile(legacyPath, name) {
  const target = join(KEYS_DIR, name);
  if (existsSync(target) || !existsSync(legacyPath)) return target;
  const bytes = readFileSync(legacyPath);
  writeSecretFile(name, bytes);
  if (!readFileSync(target).equals(bytes)) throw new Error(`migrating ${name} into the keys folder did not copy it intact`);
  shredFile(legacyPath);
  return target;
}
