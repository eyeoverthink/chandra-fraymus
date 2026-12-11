// HIPAA 45 CFR 164.312 technical safeguards, mapped to Chandra's concrete controls (gauntlet r11 D6, 2026-12-11).
//
// Each standard lists its implementation specifications (required or addressable, as the rule marks them), the Chandra
// control that answers it with the source files that hold it, the evidence observed on THIS install when the map is
// built (database file header, receipt-chain verification, pairing / sealing / bind settings), a status and the gaps.
// Status rules: 'met' only when every required spec has a control and the observed evidence holds; 'partial' when a
// control exists but an addressable spec is unanswered or a setting weakens it; 'gap' when a required spec is missing
// or the evidence fails. Gaps are named plainly (e.g. SQLite is not encrypted at rest). This is a working map for the
// owner and an auditor to start from — not a compliance opinion and not a substitute for a risk analysis (164.308).
import { existsSync, openSync, readSync, closeSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, PRODUCTION, HOST, IS_LOOPBACK_BIND } from '../config.js';
import { db } from '../db.js';
import { uiPairingRequired } from '../local-operator.js';
import { verifyChain, signingKeyInfo } from '../fleet/receipts.js';
import { DEFAULT_PAT_TTL_DAYS } from '../mcp/auth.js';
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const HIPAA_SPEC = 'HIPAA Security Rule, 45 CFR 164.312 (technical safeguards)';
export const HIPAA_DISCLAIMER = 'A working map from each 164.312 safeguard to the Chandra control and the evidence observed when this pack was built. It is not a compliance opinion, not an auditor\'s attestation, and does not cover the administrative (164.308) or physical (164.310) safeguards.';

const spec = (name, kind) => ({ name, kind });

/** Standards, their specs, and the words that put a finding under each. */
export const HIPAA_STANDARDS = [
  { id: '164.312(a)(1)', name: 'Access control', specs: [spec('Unique user identification', 'required'), spec('Emergency access procedure', 'required'), spec('Automatic logoff', 'addressable'), spec('Encryption and decryption', 'addressable')],
    words: /\b(access control|authori[sz]\w*|idor|permission\w*|privilege\w*|rbac|scope\w*|logoff|log ?out|idle|encrypt\w* at rest|at[- ]rest|missing auth\w*)\b/i },
  { id: '164.312(b)', name: 'Audit controls', specs: [spec('Audit controls', 'required')],
    words: /\b(log|logs|logged|logging|audit\w*|monitor\w*|trail|receipt\w*|siem)\b/i },
  { id: '164.312(c)(1)', name: 'Integrity', specs: [spec('Mechanism to authenticate electronic PHI', 'addressable')],
    words: /\b(integrity|tamper\w*|unsigned|signature\w*|checksum\w*|hash\w*|modif\w*|injection|sqli|xss)\b/i },
  { id: '164.312(d)', name: 'Person or entity authentication', specs: [spec('Person or entity authentication', 'required')],
    words: /\b(authenticat\w*|login|password\w*|credential\w*|token\w*|session\w*|cookie\w*|mfa|2fa|jwt|api key|brute)\b/i },
  { id: '164.312(e)(1)', name: 'Transmission security', specs: [spec('Integrity controls', 'addressable'), spec('Encryption', 'addressable')],
    words: /\b(tls|ssl|https?|plain ?text|cleartext|transport|transmission|in transit|egress|exfiltrat\w*|ssrf|cors|wire)\b/i },
];

/** Words-based safeguard mapping for one finding (like the SOC 2 criteria mapping). */
export function mapFindingToHipaa({ title = '', category = '', description = '' } = {}) {
  const text = `${category} ${title} ${description}`;
  return HIPAA_STANDARDS.map(s => { const m = text.match(s.words); return m ? { id: s.id, why: `matched "${m[0]}"` } : null; }).filter(Boolean);
}

function dbHeader(dataDir) {
  const file = join(dataDir, 'chandra.db');
  if (!existsSync(file)) return { header: null, file };
  const fd = openSync(file, 'r');
  try { const b = Buffer.alloc(16); const bytes = readSync(fd, b, 0, 16, 0); return { header: b.subarray(0, bytes).toString('latin1').replace(/\0+$/, ''), bytes, file }; }
  finally { closeSync(fd); }
}

/** Observe the controls on this install (never throws; anything unreadable is reported as unknown). */
export function observeControls({ env = process.env, dataDir = DATA_DIR } = {}) {
  const safe = (fn, fallback) => { try { return fn(); } catch (e) { return typeof fallback === 'function' ? fallback(e) : fallback; } };
  const h = safe(() => dbHeader(dataDir), e => ({ header: null, error: e.message }));
  const chain = safe(() => { const v = verifyChain({ signatures: false }); return { ok: v.ok, length: v.length, problems: v.problems.slice(0, 5) }; }, e => ({ ok: false, length: 0, problems: [e.message] }));
  return {
    dbHeader: h.header,
    // a SQLCipher / encrypted file does not start with the plain SQLite magic string
    // an empty or truncated file proves nothing either way (review 2026-12-11): only a full 16-byte header counts
    dbEncryptedAtRest: h.header == null || !(h.bytes >= 16) ? null : !/^SQLite format 3/.test(h.header),
    // a written break-glass procedure, if the owner adds one (docs/BREAK-GLASS.md); its absence is an (a)(1) gap
    emergencyProcedure: safe(() => existsSync(join(REPO_ROOT, 'docs', 'BREAK-GLASS.md')), false),
    receiptChain: chain,
    adminAuditReceipts: safe(() => db.prepare("SELECT COUNT(*) AS n FROM tool_receipts WHERE kind IN ('admin_audit','admin_audit_denied')").get().n, null),
    pairingRequired: uiPairingRequired(env),
    loopbackTrust: env.CHANDRA_LOOPBACK_TRUST !== '0',
    requireApiAuth: env.CHANDRA_REQUIRE_API_AUTH === '1',
    production: PRODUCTION, host: HOST, loopbackBind: IS_LOOPBACK_BIND,
    patDefaultTtlDays: DEFAULT_PAT_TTL_DAYS,
    sealAll: env.CHANDRA_SEAL_ALL === '1',
    phoneBridge: env.PHONE_BRIDGE === '1',
    receiptKeyProtection: safe(() => signingKeyInfo().protection || 'file', 'unknown'),
  };
}

const ev = (what, observed) => ({ what, observed });

/** The map, from observed facts (pure: tests pass facts in). */
export function hipaaMapping(facts) {
  const f = facts || {};
  const out = [];
  const add = (id, control, where, evidence, gaps, status) => {
    const s = HIPAA_STANDARDS.find(x => x.id === id);
    out.push({ id, name: s.name, implementationSpecs: s.specs, control, where, evidence, gaps, status });
  };

  // (a)(1) Access control
  {
    const gaps = [];
    if (f.dbEncryptedAtRest === false) gaps.push('Encryption and decryption: the SQLite database (data/chandra.db) is not encrypted at rest; only the receipt signing key is wrapped. Use full-disk encryption (BitLocker) on this PC or move to SQLCipher.');
    if (f.dbEncryptedAtRest == null) gaps.push('Encryption and decryption: the database file could not be read, so encryption at rest is unverified.');
    if (f.emergencyProcedure !== true) gaps.push('Emergency access procedure: no written break-glass procedure (docs/BREAK-GLASS.md). The operator secret (data/keys/operator-secret.txt) is the de facto path; document who may use it and how use is reviewed.');
    if (f.loopbackTrust && !f.requireApiAuth) gaps.push('Unique user identification: tokenless loopback reads (most GET routes) and the local operator are one shared identity, not a named user. Gating loopback reads is pending the owner\'s decision (docs/THREAT-MODEL.md).');
    gaps.push('Automatic logoff: the page cookie lasts for the browser session and tokens default to ' + (f.patDefaultTtlDays ?? 90) + ' days; there is no idle timeout.');
    add('164.312(a)(1)',
      'Scoped personal access tokens and OAuth client_credentials (read / run / admin) identify each API caller; admin writes need the admin scope or Chandra\'s own paired page (cookie + X-Chandra-UI + same-origin); a strict Host / Origin / Sec-Fetch-Site allow-list refuses other sites; the server binds to loopback unless production says otherwise.',
      ['server/mcp/auth.js', 'server/local-operator.js', 'server/local-http.js', 'server/config.js'],
      [ev('server bind address', `${f.host ?? 'unknown'} (loopback: ${f.loopbackBind ?? 'unknown'})`), ev('UI pairing required', f.pairingRequired ?? 'unknown'),
        ev('token required for every API call (CHANDRA_REQUIRE_API_AUTH=1)', f.requireApiAuth ?? 'unknown'), ev('database file header', f.dbHeader ?? 'unreadable'),
        ev('database encrypted at rest', f.dbEncryptedAtRest ?? 'unknown'), ev('default token lifetime (days)', f.patDefaultTtlDays ?? 'unknown')],
      // required specs: unique user identification and emergency access; either missing is a gap. Otherwise partial
      // (automatic logoff and encryption are addressable and still open).
      gaps, (f.emergencyProcedure !== true || (f.loopbackTrust && !f.requireApiAuth)) ? 'gap' : 'partial');
  }
  // (b) Audit controls
  {
    const ok = f.receiptChain?.ok === true;
    const gaps = [];
    if (!ok) gaps.push(`The receipt chain did not verify: ${(f.receiptChain?.problems || ['unknown']).join('; ')}`);
    gaps.push('Reads (GET) are not audited; only tool calls, runs, approvals and admin writes (allowed and refused) leave receipts.');
    add('164.312(b)',
      'Every tool call, run, approval decision and admin write (and every refused admin write, coalesced) appends an Ed25519-signed SVA-ER/1 receipt to a hash chain (seq + prev_hash) with a signed head anchor kept outside the database, so a deleted, edited or reordered row is detected.',
      ['server/fleet/receipts.js', 'server/mcp/auth.js'],
      [ev('receipt chain verifies (hashes, links, anchor)', ok), ev('chained receipts', f.receiptChain?.length ?? 'unknown'), ev('admin audit receipts (allowed + refused)', f.adminAuditReceipts ?? 'unknown')],
      // review 2026-12-11: reads of PHI are not audited, so a verifying chain makes this partial, never met
      gaps, ok ? 'partial' : 'gap');
  }
  // (c)(1) Integrity
  add('164.312(c)(1)',
    'Tool outputs, run results, evidence packs and rights dossiers are hashed (SHA-256) and signed with Chandra\'s receipt key; packs and receipts verify offline with npx @eyeoverthink/ai-receipt; SQLite runs in WAL mode with transactional writes.',
    ['server/security/signed-doc.js', 'server/fleet/receipts.js', 'server/db.js'],
    [ev('receipt signing key protection', f.receiptKeyProtection ?? 'unknown'), ev('receipt chain verifies', f.receiptChain?.ok ?? 'unknown')],
    ['Mechanism to authenticate electronic PHI: individual database rows (messages, saved notes) are not signed or MAC\'d, so an edit made directly to data/chandra.db is not detected unless it touches a receipt.'],
    'partial');
  // (d) Person or entity authentication
  {
    const gaps = [];
    if (!f.pairingRequired) gaps.push('UI pairing is off: any local process can fetch the page cookie, so the browser page is not bound to a person. Set CHANDRA_UI_PAIRING=1 (on by default in production).');
    if (f.loopbackTrust && !f.requireApiAuth) gaps.push('Loopback requests are trusted without a credential for reads and run-scope writes (owner\'s pending decision).');
    gaps.push('No second factor: a bearer token or the pairing code alone authenticates.');
    add('164.312(d)',
      'Bearer tokens are stored only as SHA-256 hashes and compared in constant time, with expiry and failure throttling; OAuth client_credentials for services; one-time pairing codes (5 minutes) bind the browser page; phone tokens are a separate kind limited to five phone tools.',
      ['server/mcp/auth.js', 'server/local-operator.js', 'server/phone/bridge.js'],
      [ev('UI pairing required', f.pairingRequired ?? 'unknown'), ev('loopback trusted without a token', f.loopbackTrust ?? 'unknown'), ev('production mode', f.production ?? 'unknown')],
      gaps, 'partial');
  }
  // (e)(1) Transmission security
  {
    const gaps = [];
    if (!f.loopbackBind) gaps.push('The server is bound to a network address and has no built-in TLS: it must sit behind a TLS-terminating proxy, which this check cannot see.');
    else gaps.push('No built-in TLS: safe while bound to loopback; any network exposure needs a TLS-terminating proxy.');
    if (!f.sealAll) gaps.push('PHI sealing before model egress is opt-in (privacyMode per agent, or CHANDRA_SEAL_ALL=1) and is off on this install, so prompts sent to an external model provider may carry PHI. Turning it on by default is pending the owner\'s decision.');
    else gaps.push('PHI sealing is on for every agent; the sealer is pattern-based and has known misses (lowercase names, some national ID formats).');
    add('164.312(e)(1)',
      'The server binds to loopback by default; the phone bridge listens only on the tailnet (WireGuard-encrypted) address with phone-only tokens; outbound model prompts can be sealed (PHI replaced by reversible placeholders) before they leave the machine; the strict Origin / Host allow-list refuses cross-site requests.',
      ['server/config.js', 'server/phone/bridge.js', 'server/privacy/phi-seal.js', 'server/local-http.js'],
      [ev('server bind address', `${f.host ?? 'unknown'} (loopback: ${f.loopbackBind ?? 'unknown'})`), ev('phone bridge enabled', f.phoneBridge ?? 'unknown'), ev('PHI sealing for every agent (CHANDRA_SEAL_ALL=1)', f.sealAll ?? 'unknown')],
      gaps, 'partial');
  }
  return out;
}

/** The HIPAA section of an evidence pack. */
export function hipaaSection({ now = Date.now(), facts = observeControls() } = {}) {
  return { spec: HIPAA_SPEC, disclaimer: HIPAA_DISCLAIMER, observedAt: new Date(now).toISOString(), facts, safeguards: hipaaMapping(facts) };
}
