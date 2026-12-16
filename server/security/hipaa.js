// HIPAA 45 CFR 164.312 technical safeguards, mapped to Chandra's concrete controls (gauntlet r11 D6, 2026-12-11).
//
// Each standard lists its implementation specifications (required or addressable, as the rule marks them), the Chandra
// control that answers it with the source files that hold it, the evidence observed on THIS install when the map is
// built (database file header, receipt-chain verification, pairing / sealing / bind settings), a status and the gaps.
// Status rules (round 18: computed from per-spec checks, never a fixed string): 'met' only when every check holds on
// the observed facts; 'partial' when a check is unanswered, unknown or weakened by a setting; 'gap' when a required
// spec is missing or the evidence fails (a broken receipt chain, a network bind without TLS, sealing off). A second
// map (hipaaForScan) covers a SCANNED application from its findings, and every map says which target it describes. Gaps are named plainly (e.g. SQLite is not encrypted at rest). This is a working map for the
// owner and an auditor to start from — not a compliance opinion and not a substitute for a risk analysis (164.308).
import { existsSync, openSync, readSync, closeSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, PRODUCTION, HOST, IS_LOOPBACK_BIND } from '../config.js';
import { db } from '../db.js';
import { uiPairingRequired } from '../local-operator.js';
import { verifyChain, signingKeyInfo } from '../fleet/receipts.js';
import { DEFAULT_PAT_TTL_DAYS } from '../mcp/auth.js';
import { isAdvisory } from './tier.js';
import { annotateEntries, rowDynamic, rowNote } from './dast/evidence.js';   // DAST hook (2026-12-12)
import { ONE_LINEAGE } from './principal.js';
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const HIPAA_SPEC = 'HIPAA Security Rule, 45 CFR 164.312 (technical safeguards)';
export const HIPAA_DISCLAIMER = 'A working map from each 164.312 safeguard to the Chandra control and the evidence observed when this pack was built. It is not a compliance opinion, not an auditor\'s attestation, and does not cover the administrative (164.308) or physical (164.310) safeguards.';

const spec = (name, kind) => ({ name, kind });

/** Standards, their specs, and the words that put a finding under each. */
export const HIPAA_STANDARDS = [
  { id: '164.312(a)(1)', name: 'Access control', specs: [spec('Unique user identification', 'required'), spec('Emergency access procedure', 'required'), spec('Automatic logoff', 'addressable'), spec('Encryption and decryption', 'addressable')],
    words: /\b(access control|authori[sz]\w*|idor|permission\w*|privilege\w*|rbac|scope\w*|logoff|log ?out|idle|encrypt\w* at rest|at[- ]rest|unencrypt\w*|backups?|missing auth\w*)\b/i },
  { id: '164.312(b)', name: 'Audit controls', specs: [spec('Audit controls', 'required')],
    words: /\b(log|logs|logged|logging|audit\w*|monitor\w*|trail|receipt\w*|siem)\b/i },
  { id: '164.312(c)(1)', name: 'Integrity', specs: [spec('Mechanism to authenticate electronic PHI', 'addressable')],
    words: /\b(integrity|tamper\w*|unsigned|signature\w*|checksum\w*|hash\w*|modif\w*|injection|sqli|xss)\b/i },
  { id: '164.312(d)', name: 'Person or entity authentication', specs: [spec('Person or entity authentication', 'required')],
    words: /\b(authenticat\w*|login|password\w*|credential\w*|token\w*|session\w*|cookie\w*|mfa|2fa|jwt|api key|brute|hard[- ]?coded|secret\w*|keys?|redirect\w*|phish\w*)\b/i },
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
    // round 18: facts the code base fixes today (no idle timeout, GET reads not receipted, rows not MAC'd, no second
    // factor) are stated as false; facts this check cannot see (a TLS proxy in front, which model providers are used)
    // stay null, and null never counts as met
    automaticLogoff: false, readsAudited: false, rowsAuthenticated: false, mfa: false,
    tlsInFront: null, externalModelEgress: null,
  };
}

const ev = (what, observed) => ({ what, observed });
// One implementation spec judged from the facts: state is met | partial | gap | unknown, `gap` says what is missing.
const chk = (spec, state, gap = null) => ({ spec, state, gap });
/** Status from the checks (round 18: never a fixed string): any gap -> gap; every check met -> met; else partial. */
const statusOf = (checks) => (checks.some(c => c.state === 'gap') ? 'gap' : checks.every(c => c.state === 'met') ? 'met' : 'partial');
/** "receipt chain verifies" only with receipts to verify: 0 receipts proves nothing (round 18, vacuous pass). */
export function chainEvidence(chain) {
  if (!chain || typeof chain.ok !== 'boolean') return 'unknown';
  if (!chain.ok) return false;
  return Number(chain.length) > 0 ? true : 'unproven (0 receipts: nothing to verify yet)';
}

/**
 * The map, from observed facts (pure: tests pass facts in). Round 18: every status is computed from the facts through
 * the per-spec checks below, so any safeguard can be met, partial or gap; nothing is hard-coded. Facts the install
 * cannot observe (automatic logoff, read auditing, row MACs, MFA, a TLS proxy) are absent unless given, and an absent
 * fact never counts as met.
 */
export function hipaaMapping(facts) {
  const f = facts || {};
  const out = [];
  const chain = f.receiptChain || null;
  const chainOk = chain?.ok === true, chainBroken = chain?.ok === false, chainEmpty = chainOk && !(Number(chain.length) > 0);
  const add = (id, control, where, evidence, checks) => {
    const s = HIPAA_STANDARDS.find(x => x.id === id);
    out.push({ id, name: s.name, implementationSpecs: s.specs, control, where, evidence, checks: checks.map(c => ({ spec: c.spec, state: c.state })), gaps: checks.filter(c => c.state !== 'met' && c.gap).map(c => c.gap), status: statusOf(checks) });
  };
  const sharedIdentity = f.loopbackTrust === true && f.requireApiAuth !== true;
  // review r18: met only on positive facts (a token is required, or loopback is not trusted); a missing fact is unknown
  const everyCallerNamed = f.requireApiAuth === true || f.loopbackTrust === false;

  // (a)(1) Access control
  add('164.312(a)(1)',
    'Scoped personal access tokens and OAuth client_credentials (read / run / admin) identify each API caller; admin writes need the admin scope or Chandra\'s own paired page (cookie + X-Chandra-UI + same-origin); a strict Host / Origin / Sec-Fetch-Site allow-list refuses other sites; the server binds to loopback unless production says otherwise.',
    ['server/mcp/auth.js', 'server/local-operator.js', 'server/local-http.js', 'server/config.js'],
    [ev('server bind address', `${f.host ?? 'unknown'} (loopback: ${f.loopbackBind ?? 'unknown'})`), ev('UI pairing required', f.pairingRequired ?? 'unknown'),
      ev('token required for every API call (CHANDRA_REQUIRE_API_AUTH=1)', f.requireApiAuth ?? 'unknown'), ev('database file header', f.dbHeader ?? 'unreadable'),
      ev('database encrypted at rest', f.dbEncryptedAtRest ?? 'unknown'), ev('automatic logoff (idle timeout)', f.automaticLogoff ?? 'none observed'), ev('default token lifetime (days)', f.patDefaultTtlDays ?? 'unknown')],
    [
      sharedIdentity ? chk('Unique user identification', 'gap', 'Unique user identification: tokenless loopback reads (most GET routes) and the local operator are one shared identity, not a named user. Gating loopback reads is pending the owner\'s decision (docs/THREAT-MODEL.md).')
        : everyCallerNamed ? chk('Unique user identification', 'met')
          : chk('Unique user identification', 'unknown', 'Unique user identification: whether loopback callers are trusted without a token is unknown, so a shared identity cannot be ruled out.'),
      f.emergencyProcedure === true ? chk('Emergency access procedure', 'met')
        : chk('Emergency access procedure', 'gap', 'Emergency access procedure: no written break-glass procedure (docs/BREAK-GLASS.md). The operator secret (data/keys/operator-secret.txt) is the de facto path; document who may use it and how use is reviewed.'),
      f.automaticLogoff === true ? chk('Automatic logoff', 'met')
        : chk('Automatic logoff', 'partial', 'Automatic logoff: the page cookie lasts for the browser session and tokens default to ' + (f.patDefaultTtlDays ?? 90) + ' days; there is no idle timeout.'),
      f.dbEncryptedAtRest === true ? chk('Encryption and decryption', 'met')
        : f.dbEncryptedAtRest === false ? chk('Encryption and decryption', 'partial', 'Encryption and decryption: the SQLite database (data/chandra.db) is not encrypted at rest; only the receipt signing key is wrapped. Use full-disk encryption (BitLocker) on this PC or move to SQLCipher.')
          : chk('Encryption and decryption', 'unknown', 'Encryption and decryption: the database file could not be read, so encryption at rest is unverified.'),
    ]);
  // (b) Audit controls
  add('164.312(b)',
    'Every tool call, run, approval decision and admin write (and every refused admin write, coalesced) appends an Ed25519-signed SVA-ER/1 receipt to a hash chain (seq + prev_hash) with a signed head anchor kept outside the database, so a deleted, edited or reordered row is detected.',
    ['server/fleet/receipts.js', 'server/mcp/auth.js'],
    [ev('receipt chain verifies (hashes, links, anchor)', chainEvidence(chain)), ev('chained receipts', chain?.length ?? 'unknown'), ev('admin audit receipts (allowed + refused)', f.adminAuditReceipts ?? 'unknown'), ev('reads (GET) audited', f.readsAudited ?? false)],
    [
      chainBroken ? chk('Audit controls', 'gap', `The receipt chain did not verify: ${(chain.problems || ['unknown']).join('; ')}`)
        : !chain ? chk('Audit controls', 'unknown', 'The receipt chain could not be checked.')
          : chainEmpty ? chk('Audit controls', 'partial', 'The receipt chain holds 0 receipts, so there is nothing yet to prove it records activity: unproven, not verified.')
            : f.readsAudited === true ? chk('Audit controls', 'met')
              : chk('Audit controls', 'partial', 'Reads (GET) are not audited; only tool calls, runs, approvals and admin writes (allowed and refused) leave receipts.'),
    ]);
  // (c)(1) Integrity
  add('164.312(c)(1)',
    'Tool outputs, run results, evidence packs and rights dossiers are hashed (SHA-256) and signed with Chandra\'s receipt key; packs and receipts verify offline with npx @eyeoverthink/ai-receipt; SQLite runs in WAL mode with transactional writes.',
    ['server/security/signed-doc.js', 'server/fleet/receipts.js', 'server/db.js'],
    [ev('receipt signing key protection', f.receiptKeyProtection ?? 'unknown'), ev('receipt chain verifies', chainEvidence(chain)), ev('database rows signed or MAC\'d', f.rowsAuthenticated ?? false)],
    [
      chainBroken ? chk('Mechanism to authenticate electronic PHI', 'gap', `Mechanism to authenticate electronic PHI: the signed receipt chain that authenticates outputs failed verification (${(chain.problems || ['unknown']).join('; ')}), so altered records may go undetected.`)
        : (!chain || chainEmpty) ? chk('Mechanism to authenticate electronic PHI', 'partial', 'Mechanism to authenticate electronic PHI: the receipt chain is empty or unreadable, so the signing mechanism is unproven on this install.')
          : f.rowsAuthenticated === true ? chk('Mechanism to authenticate electronic PHI', 'met')
            : chk('Mechanism to authenticate electronic PHI', 'partial', 'Mechanism to authenticate electronic PHI: individual database rows (messages, saved notes) are not signed or MAC\'d, so an edit made directly to data/chandra.db is not detected unless it touches a receipt.'),
    ]);
  // (d) Person or entity authentication
  add('164.312(d)',
    'Bearer tokens are stored only as SHA-256 hashes and compared in constant time, with expiry and failure throttling; OAuth client_credentials for services; one-time pairing codes (5 minutes) bind the browser page; phone tokens are a separate kind limited to five phone tools.',
    ['server/mcp/auth.js', 'server/local-operator.js', 'server/phone/bridge.js'],
    [ev('UI pairing required', f.pairingRequired ?? 'unknown'), ev('loopback trusted without a token', f.loopbackTrust ?? 'unknown'), ev('production mode', f.production ?? 'unknown'), ev('second factor', f.mfa ?? 'none observed')],
    [
      everyCallerNamed ? chk('Every caller presents a credential', 'met')
        : !sharedIdentity ? chk('Every caller presents a credential', 'unknown', 'Whether loopback callers must present a credential is unknown.')
        : f.loopbackBind === false ? chk('Every caller presents a credential', 'gap', 'Loopback requests are trusted without a credential while the server is bound to a network address: a reverse proxy on this machine makes every remote caller look local.')
          : chk('Every caller presents a credential', 'partial', 'Loopback requests are trusted without a credential for reads and run-scope writes (owner\'s pending decision).'),
      f.pairingRequired === true ? chk('Browser page bound to a person', 'met')
        : chk('Browser page bound to a person', f.loopbackBind === false ? 'gap' : 'partial', `UI pairing is off: any local process can fetch the page cookie, so the browser page is not bound to a person${f.loopbackBind === false ? ', and the server is reachable from the network' : ''}. Set CHANDRA_UI_PAIRING=1 (on by default in production).`),
      f.mfa === true ? chk('Second factor', 'met') : chk('Second factor', 'partial', 'No second factor: a bearer token or the pairing code alone authenticates.'),
    ]);
  // (e)(1) Transmission security
  const transportSafe = f.loopbackBind === true || f.tlsInFront === true;
  add('164.312(e)(1)',
    'The server binds to loopback by default; the phone bridge listens only on the tailnet (WireGuard-encrypted) address with phone-only tokens; outbound model prompts can be sealed (PHI replaced by reversible placeholders) before they leave the machine; the strict Origin / Host allow-list refuses cross-site requests.',
    ['server/config.js', 'server/phone/bridge.js', 'server/privacy/phi-seal.js', 'server/local-http.js'],
    [ev('server bind address', `${f.host ?? 'unknown'} (loopback: ${f.loopbackBind ?? 'unknown'})`), ev('TLS-terminating proxy seen in front', f.tlsInFront ?? 'not visible to this check'), ev('phone bridge enabled', f.phoneBridge ?? 'unknown'), ev('PHI sealing for every agent (CHANDRA_SEAL_ALL=1)', f.sealAll ?? 'unknown')],
    [
      transportSafe ? chk('Encryption', 'met')
        : f.loopbackBind === false ? chk('Encryption', 'gap', 'The server is bound to a network address and has no built-in TLS, and no TLS-terminating proxy was seen in front of it.')
          : chk('Encryption', 'unknown', 'The bind address is unknown, so whether traffic leaves the machine unencrypted is unknown.'),
      f.sealAll === true || f.externalModelEgress === false ? chk('PHI leaving for model providers', 'met')
        : chk('PHI leaving for model providers', 'gap', 'PHI sealing before model egress is opt-in (privacyMode per agent, or CHANDRA_SEAL_ALL=1) and is off on this install, so prompts sent to an external model provider may carry PHI. Turning it on by default is pending the owner\'s decision.'),
      f.egressIntegrity === false ? chk('Integrity controls', 'partial', 'An outbound connection was observed without TLS integrity protection.')
        : transportSafe ? chk('Integrity controls', 'met') : chk('Integrity controls', 'partial', 'Integrity controls: without TLS on the listener, transmitted data is not protected against modification.'),
    ]);
  if (f.sealAll === true) out[out.length - 1].notes = ['PHI sealing is on for every agent; the sealer is pattern-based and has known misses (lowercase names, some national ID formats).'];
  return out;
}

// ── the SCANNED app's 164.312 table (round 18): findings of security.scan mapped by rule id ─────────────────────────
/** Rule id -> the 164.312 standards (and spec) a finding of that rule bears on. */
export const RULE_TO_HIPAA = {
  'express/missing-auth': [['164.312(a)(1)', 'Unique user identification / access control'], ['164.312(d)', 'Person or entity authentication']],
  'js/path-traversal': [['164.312(a)(1)', 'Access control (files outside the allowed folder)'], ['164.312(c)(1)', 'Integrity (files can be overwritten)']],
  'js/directory-listing': [['164.312(a)(1)', 'Access control (files published by listing)']],
  'js/cors-wildcard': [['164.312(a)(1)', 'Access control (any site may call the API)']],
  'js/cors-reflected-origin': [['164.312(a)(1)', 'Access control (any site may call the API as the user)'], ['164.312(d)', 'Person or entity authentication (credentials sent cross-site)']],
  'js/ssrf': [['164.312(a)(1)', 'Access control (internal systems reachable)'], ['164.312(e)(1)', 'Transmission security (server-side requests)']],
  'js/sql-injection': [['164.312(c)(1)', 'Integrity'], ['164.312(a)(1)', 'Access control (records read without authorisation)']],
  'js/nosql-injection': [['164.312(c)(1)', 'Integrity'], ['164.312(a)(1)', 'Access control (records read without authorisation)']],
  'js/command-injection': [['164.312(c)(1)', 'Integrity (the server itself is taken over)'], ['164.312(a)(1)', 'Access control']],
  'js/code-injection': [['164.312(c)(1)', 'Integrity (the server itself is taken over)'], ['164.312(a)(1)', 'Access control']],
  'js/unsafe-eval': [['164.312(c)(1)', 'Integrity']],
  'js/prototype-pollution': [['164.312(c)(1)', 'Integrity (program behaviour altered)'], ['164.312(a)(1)', 'Access control (checks bypassed)']],
  'js/xxe': [['164.312(c)(1)', 'Integrity'], ['164.312(a)(1)', 'Access control (server files disclosed)']],
  'js/reflected-xss': [['164.312(c)(1)', 'Integrity (pages altered for the user)'], ['164.312(d)', 'Person or entity authentication (sessions stolen)']],
  'js/dom-xss': [['164.312(c)(1)', 'Integrity (pages altered for the user)'], ['164.312(d)', 'Person or entity authentication (sessions stolen)']],
  'js/open-redirect': [['164.312(d)', 'Person or entity authentication (phished credentials)']],
  'js/hardcoded-secret': [['164.312(d)', 'Person or entity authentication (a credential anyone with the code can use)'], ['164.312(a)(1)', 'Encryption and decryption (keys in source)']],
  'js/high-entropy-secret': [['164.312(d)', 'Person or entity authentication'], ['164.312(a)(1)', 'Encryption and decryption (keys in source)']],
  'config/hardcoded-credential': [['164.312(d)', 'Person or entity authentication'], ['164.312(a)(1)', 'Encryption and decryption (keys in config)']],
  'js/weak-hash': [['164.312(a)(1)', 'Encryption and decryption (weak algorithm)'], ['164.312(c)(1)', 'Integrity (forgeable digests)'], ['164.312(d)', 'Person or entity authentication (crackable stored secrets)']],
  'jwt/none-algorithm': [['164.312(d)', 'Person or entity authentication (unsigned tokens accepted)']],
  'jwt/weak-secret': [['164.312(d)', 'Person or entity authentication (guessable signing key)']],
  'jwt/no-algorithm-pin': [['164.312(d)', 'Person or entity authentication']],
  'jwt/ignore-expiration': [['164.312(d)', 'Person or entity authentication'], ['164.312(a)(1)', 'Automatic logoff (tokens never expire)']],
  // round 25
  'express/tenant-from-request': [['164.312(a)(1)', 'Access control (another tenant’s records reachable)']],
  'express/csrf': [['164.312(a)(1)', 'Access control (actions taken in a signed-in user’s name from another site)'], ['164.312(d)', 'Person or entity authentication (the request is not proven to come from the person)']],
  'js/unsafe-upload': [['164.312(c)(1)', 'Integrity (uploaded files served or overwritten)'], ['164.312(a)(1)', 'Access control (files placed where others fetch them)']],
  'js/weak-random': [['164.312(d)', 'Person or entity authentication (guessable tokens)']],
  'js/insecure-secret-compare': [['164.312(d)', 'Person or entity authentication (a key check that passes without the key)']],
  'deps/vulnerable-dependency': [['164.312(c)(1)', 'Integrity (a component with a published vulnerability)']],
  // round 19: TLS facts read from code, config and IaC drive transmission security
  'tls/verification-disabled': [['164.312(e)(1)', 'Transmission security: integrity controls and encryption (certificate checks off)']],
  'tls/disabled': [['164.312(e)(1)', 'Transmission security: encryption (TLS turned off)']],
  'tls/plaintext-http': [['164.312(e)(1)', 'Transmission security: encryption (plain http://)']],
  'iac/public-storage': [['164.312(a)(1)', 'Access control (public bucket)']],
  'iac/public-database': [['164.312(a)(1)', 'Access control (database open to the internet)'], ['164.312(e)(1)', 'Transmission security (exposed endpoint)']],
  'iac/unencrypted-storage': [['164.312(a)(1)', 'Encryption and decryption (storage not encrypted at rest)']],
  'iac/open-ingress': [['164.312(a)(1)', 'Access control (ingress open to 0.0.0.0/0)'], ['164.312(e)(1)', 'Transmission security']],
  'iac/privileged-container': [['164.312(a)(1)', 'Access control (container can take over the host)'], ['164.312(c)(1)', 'Integrity']],
  'iac/host-path-mount': [['164.312(a)(1)', 'Access control (container reaches the node files)'], ['164.312(c)(1)', 'Integrity']],
  'iac/unpinned-image': [['164.312(c)(1)', 'Integrity (unpinned base image)']],
  'iac/actions-expression-injection': [['164.312(c)(1)', 'Integrity (build pipeline taken over)'], ['164.312(d)', 'Person or entity authentication (pipeline secrets exposed)']],
  'iac/actions-untrusted-checkout': [['164.312(c)(1)', 'Integrity (untrusted code in a privileged workflow)']],
  // round 20: IaC breadth
  'iac/root-container': [['164.312(a)(1)', 'Access control (container runs as root)'], ['164.312(c)(1)', 'Integrity']],
  'iac/exposed-service': [['164.312(a)(1)', 'Access control (database or PHI service exposed outside the cluster)'], ['164.312(e)(1)', 'Transmission security (exposed endpoint)']],
  'iac/public-network-access': [['164.312(a)(1)', 'Access control (data service reachable from the internet)'], ['164.312(e)(1)', 'Transmission security (exposed endpoint)']],
  'iac/remote-script': [['164.312(c)(1)', 'Integrity (unverified code run at build time)']],
  'iac/remote-add': [['164.312(c)(1)', 'Integrity (unverified download in the image)']],
  'tls/weak-protocol': [['164.312(e)(1)', 'Transmission security: encryption (TLS 1.0/1.1 allowed)']],
  'template/unescaped-output': [['164.312(c)(1)', 'Integrity (pages altered for the user)'], ['164.312(d)', 'Person or entity authentication (sessions stolen)']],
  'git/secret-in-history': [['164.312(d)', 'Person or entity authentication (a leaked credential still valid until rotated)'], ['164.312(a)(1)', 'Encryption and decryption (keys in history)']],
  // DAST hook (2026-12-12): an entry a dynamic probe got into without valid credentials
  'dast/verified-open': [['164.312(a)(1)', 'Access control (a dynamic probe got in without valid credentials)'], ['164.312(d)', 'Person or entity authentication (a stranger was not refused)']],
};
/** Round 19: Python / Go / Java rules map like the JavaScript rule with the same suffix (py/sql-injection ~ js/sql-injection). */
export function hipaaOfRule(ruleId) {
  if (RULE_TO_HIPAA[ruleId]) return RULE_TO_HIPAA[ruleId];
  const suffix = String(ruleId || '').split('/').pop();
  if (suffix === 'unsafe-deserialization') return [['164.312(c)(1)', 'Integrity (the server itself is taken over)'], ['164.312(a)(1)', 'Access control']];
  if (suffix === 'missing-auth') return RULE_TO_HIPAA['express/missing-auth'];
  // round 30 (ruling 3)
  if (suffix === 'mass-assignment') return [['164.312(a)(1)', 'Access control (the caller sets any field, a role or owner included)'], ['164.312(c)(1)', 'Integrity (records changed beyond what the caller may change)']];
  if (suffix === 'csrf') return RULE_TO_HIPAA['express/csrf'];

  return RULE_TO_HIPAA[`js/${suffix}`] || [];
}
/** Which safeguards a language's rules can speak to (round 19 coverage: a safeguard backed by 0 analysed files is not assessed). */
const ALL4 = ['164.312(a)(1)', '164.312(c)(1)', '164.312(d)', '164.312(e)(1)'];
export const LANG_SAFEGUARDS = {
  javascript: ALL4, typescript: ALL4, markup: ALL4, python: ALL4, go: ALL4, java: ALL4,
  template: ['164.312(c)(1)', '164.312(d)'],
  terraform: ALL4, bicep: ALL4, dockerfile: ['164.312(a)(1)', '164.312(c)(1)', '164.312(d)'], yaml: ALL4, json: ['164.312(a)(1)', '164.312(d)', '164.312(e)(1)'],
  env: ['164.312(a)(1)', '164.312(d)', '164.312(e)(1)'], config: ['164.312(a)(1)', '164.312(d)', '164.312(e)(1)'],
};
export const HIPAA_SCAN_DISCLAIMER = 'A map of the scanned application\'s code findings onto 164.312. A pattern scanner can show where a safeguard is weak; it is not proof that any safeguard is met, not a compliance opinion, and it covers only the files it analysed (see coverage). It reads TLS settings written in code, config and IaC, but cannot see a TLS proxy in front, audit logging, backups or the administrative and physical safeguards.';

/**
 * The 164.312 table of a SCANNED app (not Chandra's own install): each standard lists the open findings that bear on
 * it. Status: gap (an open critical/high in the main list), partial (open lower findings, likely-safe ones, accepted
 * risks or requests pending second review), no-findings (the scanner has rules for it and found nothing: not proof),
 * for access control and authentication inventory-needs-confirmation (round 21: no gaps in the entry points found, but
 * only a person can say the list is complete) or no-gaps-found (an admin confirmed the inventory of this exact code),
 * not-assessed (no scanner rule looks at it, e.g. audit controls). Never "met". Works on scanRepo() findings or on
 * stored findings (listScanFindings), whose fixed, gone and confirmed false-positive entries drop out.
 */
export function hipaaForScan({ root, findings = [], now = Date.now(), scanned, coverage = null, confirmation = null, scanId = null, approvedEntries = null, declarations = null, dynamic = null } = {}) {
  // review r18: a root with no scan on record is "not scanned", never "no findings" (absence of a scan is not evidence)
  const wasScanned = scanned ?? (findings || []).length > 0;
  // round 25 (ruling 3): an entry declared public by design in .chandra-security.json counts as public only once two
  // different named admins approved that declaration (`approvedEntries`: { id -> [names] }); its missing-auth finding
  // then leaves the count. Unapproved declarations change nothing.
  const approvals = approvedEntries instanceof Map ? approvedEntries : new Map(Object.entries(approvedEntries || {}));
  const declaredOk = (e) => !!(e && e.declared && (approvals.get(e.declared.id) || []).length >= 2);
  // round 28 (ruling 1): declarations two people of ONE administrator lineage approved: shown, never counted
  const oneLineageDecl = new Map((Array.isArray(declarations) ? declarations : []).filter(d => d.oneLineage).map(d => [d.id, d]));
  const oneLineageFindings = (findings || []).filter(x => x.reviewState === 'one-lineage' && x.present !== false);
  const rawEntries = coverage?.auth?.entries || null;
  const approvedAt = new Set((rawEntries || []).filter(declaredOk).map(e => `${e.file}:${e.line}`));
  const live = (findings || []).filter(x => x.present !== false && x.status !== 'fixed' && !(x.status === 'false_positive' && x.reviewState !== 'pending' && x.reviewState !== 'one-lineage'))
    .filter(x => !(x.ruleId === 'express/missing-auth' && approvedAt.has(`${x.file}:${x.line}`)));
  // DAST hook (2026-12-12): a dynamic run that still counts adds a high finding for every verified-open entry
  if (dynamic?.valid && Array.isArray(dynamic.findings)) live.push(...dynamic.findings);
  // round 19 (F2): statuses follow coverage. "No scanner findings" needs files of a language with rules for the
  // safeguard to have been analysed, and at least 90% of the code files read; otherwise it is "not assessed" (none
  // read) or "partially assessed" (some read). A scan whose coverage was not recorded cannot claim "no findings".
  const cov = coverage && typeof coverage === 'object' && coverage.byLanguage ? coverage : null;
  const langs = cov ? Object.entries(cov.byLanguage) : [];
  const skippedCode = langs.filter(([, v]) => v.code && v.skipped).map(([k, v]) => `${k} ${v.skipped}${v.supported ? '' : ' (language unsupported)'}`);
  const safeguards = HIPAA_STANDARDS.map(s => {
    const assessed = Object.values(RULE_TO_HIPAA).some(list => list.some(([id]) => id === s.id));
    let linked = [];
    for (const x of live) for (const [id, spec] of hipaaOfRule(x.ruleId)) if (id === s.id) linked.push({ ruleId: x.ruleId, file: x.file, line: x.line, severity: x.severity, tier: x.tier || 'primary', status: x.status || 'open', reviewState: x.reviewState || null, spec, because: x.likelySafeBecause || null, advisory: isAdvisory(x) });
    // round 20 (coordinator ruling): likely-safe items behind a STRUCTURAL sanitizer (an allow-list with a constant fallback,
    // the driver's own escape / format with placeholders, an inline numeric cast) stay visible but do not lower the status
    const structural = linked.filter(l => l.tier === 'likely-safe' && /\[structural sanitizer/.test(l.because || ''));
    // round 21 (ruling 5): advisory-severity items are information only: shown, never lowering the status
    const advisories = linked.filter(l => l.advisory && !structural.includes(l));
    const all = linked;
    linked = linked.filter(l => !structural.includes(l) && !advisories.includes(l));
    const open = linked.filter(l => l.status === 'open' || l.reviewState === 'pending');
    const serious = open.filter(l => l.tier !== 'likely-safe' && (l.severity === 'critical' || l.severity === 'high'));
    // review r19 (2): with code present, only analysed CODE backs a safeguard (a YAML file alone does not assess access
    // control or authentication); a config-only repository is backed by its config files
    const codePresent = !!(cov && cov.codeTotal > 0);
    const backing = langs.filter(([k, v]) => (LANG_SAFEGUARDS[k] || []).includes(s.id) && (!codePresent || v.code)).reduce((n, [, v]) => n + v.analysed, 0);

    const covered = cov ? { analysed: backing, codeAnalysed: cov.codeAnalysed, codeTotal: cov.codeTotal, skipped: skippedCode } : null;
    const counts = `${linked.length} finding(s) bear on it: ${serious.length} open critical/high in the main list, ${open.length - serious.length} other open, ${linked.length - open.length} accepted risk.`;
    let status, summary;
    if (!wasScanned) { status = 'not-scanned'; summary = 'This folder has no scan on record: scan it first. Nothing here is evidence either way.'; }
    else if (!assessed) { status = 'not-assessed'; summary = 'No scanner rule looks at this safeguard; it needs a person (logs, retention, review).'; }
    else if (serious.length) { status = 'gap'; summary = counts; }
    else if (!cov) { status = linked.length ? 'partial' : 'partially-assessed'; summary = `${linked.length ? counts + ' ' : ''}The scan's coverage was not recorded (an older scan): rescan before reading "no findings" into it.`; }
    else if (!backing) { status = linked.length ? 'partial' : 'not-assessed'; summary = `${linked.length ? counts + ' ' : ''}No file of a language this scanner has rules for was analysed for this safeguard (${cov.codeAnalysed} of ${cov.codeTotal} code files analysed${skippedCode.length ? `; not analysed: ${skippedCode.join(', ')}` : ''}): nothing here is evidence either way.`; }
    else if (linked.length) { status = 'partial'; summary = counts + (cov.ratio !== null && cov.ratio < 0.9 ? ` Only ${cov.codeAnalysed} of ${cov.codeTotal} code files were analysed.` : ''); }
    else if (cov.ratio !== null && cov.ratio < 0.9) { status = 'partially-assessed'; summary = `No scanner findings in the ${cov.codeAnalysed} of ${cov.codeTotal} code files analysed (not analysed: ${skippedCode.join(', ')}): the rest was not looked at.`; }
    else { status = 'no-findings'; summary = `No scanner findings${structural.length ? ` (${structural.length} likely-safe shown: each is behind an allow-list, the driver's own escaping or a numeric cast)` : ''} in ${cov.codeTotal ? `the ${cov.codeAnalysed} of ${cov.codeTotal} code files` : `${backing} file(s)`} analysed: not proof the safeguard is met.`; }
    // round 20 (second pass, ruling 1): endpoints reached through a mount the scanner could not resolve are "auth
    // unknown". Access control and authentication there are not assessed, so those safeguards never read "no findings"
    const au = cov?.auth?.unknownCount || 0;
    if (au && (s.id === '164.312(a)(1)' || s.id === '164.312(d)') && wasScanned) {
      const ex = (cov.auth.unknown || []).slice(0, 3).map(u => `${u.method} ${u.path} (${u.file}:${u.line}): ${u.why}`).join('; ');
      const note = `${au} endpoint(s) are auth unknown: they are reached through a mount the scanner could not resolve, so authentication and access control there were not assessed (${ex}${au > 3 ? '; ...' : ''}).`;
      if (status === 'no-findings') { status = 'partially-assessed'; summary = note; }
      else summary = `${summary} ${note}`;
    }
    // round 20 (third pass, REVIEW2 ruling 1): "no findings" is earned per control. (a)(1)/(d) need every route
    // registration modelled; (c)(1) needs every call into a database-sink module followed to its sink
    const um = (cov?.auth?.unmodelledCount || 0) + (cov?.auth?.frameworks?.length || 0);
    if (um && (s.id === '164.312(a)(1)' || s.id === '164.312(d)') && wasScanned) {
      const ex = [...(cov.auth.unmodelled || []).slice(0, 3).map(u => `${u.file}:${u.line}: ${u.why}`), ...(cov.auth.frameworks || []).slice(0, 2).map(f => `${f.file}: ${f.name}`)].join('; ');
      const note = `${um} route registration(s) or framework(s) are not modelled by this scanner, so access control there was not assessed (${ex}).`;
      if (status === 'no-findings') { status = 'partially-assessed'; summary = note; } else summary = `${summary} ${note}`;
    }
    // round 20 (fifth pass, REVIEW4 ruling 5): an exposure field from a Helm value that could not be resolved
    const iu = (cov?.iacUnresolved || []).length;
    if (iu && (s.id === '164.312(a)(1)' || s.id === '164.312(e)(1)') && wasScanned) {
      const note = `${iu} exposure setting(s) come from Helm values the scanner could not resolve, so they were not assessed (${cov.iacUnresolved.slice(0, 3).map(u => `${u.file}:${u.line}: ${u.why}`).join('; ')}).`;
      if (status === 'no-findings') { status = 'partially-assessed'; summary = note; } else summary = `${summary} ${note}`;
    }
    const su = cov?.injection?.unresolvedCount || 0;
    if (su && s.id === '164.312(c)(1)' && wasScanned) {
      const note = `${su} call(s) into a module with a database sink could not be followed to it, so injection there was not assessed (${(cov.injection.unresolved || []).slice(0, 3).map(u => `${u.file}:${u.line} ${u.callee}(): ${u.why}`).join('; ')}).`;
      if (status === 'no-findings') { status = 'partially-assessed'; summary = note; } else summary = `${summary} ${note}`;
    }
    // round 20 (fifth pass, REVIEW4 ruling 2): static analysis cannot prove there is no unauthenticated route, so access
    // control and authentication never read a bare "no findings". Their best status is "no gaps found in N modelled entry
    // points (0 unmodelled)", and the network-surface inventory is attached; without an inventory they are partial
    // round 21 (ruling 1, structural): a static scanner cannot prove its inventory is complete either, so the best
    // AUTOMATIC status of (a)(1) and (d) is "inventory needs confirmation". Only an admin's confirmation of this exact
    // code (same code hash) makes it "no gaps found in the confirmed inventory"; a gap, unknown or unmodelled entry
    // overrides the confirmation. Ruling 2: zero entry points is never good news.
    // round 21b (ruling 1): a file shipped code requires that could not be analysed may hold code bearing on any
    // control the scanner assesses, so none of them reads clean while it is there
    // round 22 (ruling 2): a scan run with an exclude list, or one that ran out of budget or hit the file limit, looked at
    // less than the whole application: access control and authentication read partially assessed, naming why, and
    // can never reach the confirmed state from it
    const ps = Array.isArray(cov?.partialScan) ? cov.partialScan : [];
    if (ps.length && wasScanned && (s.id === '164.312(a)(1)' || s.id === '164.312(d)') && (status === 'no-findings' || status === 'partially-assessed')) {
      const note = `This scan did not look at the whole application (${ps.map(x => x.why).join('; ')}), so its inventory cannot be confirmed: rescan without exclusions.`;
      if (status === 'no-findings') { status = 'partially-assessed'; summary = note; } else if (!summary.includes(note)) summary = `${summary} ${note}`;
    }
    const ru = cov?.requiredUnanalysed || [];
    if (ru.length && wasScanned && assessed && (status === 'no-findings' || status === 'partially-assessed')) {
      const note = `${ru.length} file(s) that shipped code requires could not be analysed (${ru.slice(0, 3).map(u => `${u.file}: ${u.why}, required by ${u.by}`).join('; ')}${ru.length > 3 ? '; ...' : ''}), so code bearing on this control may be unread.`;
      if (status === 'no-findings') { status = 'partially-assessed'; summary = note; } else if (!summary.includes(note)) summary = `${summary} ${note}`;
    }
    let inventory, confirmationOut;
    if (s.id === '164.312(a)(1)' || s.id === '164.312(d)') {
      inventory = cov?.auth?.entries || null;
      // round 25 (ruling 3): approved declarations read public (with who approved), unapproved ones keep their state
      if (inventory && inventory.some(e => e.declared)) inventory = inventory.map(e => (e.declared ? { ...e, declared: { ...e.declared, approvedBy: approvals.get(e.declared.id) || oneLineageDecl.get(e.declared.id)?.approvedBy || [], approved: declaredOk(e), ...(oneLineageDecl.has(e.declared.id) ? { oneLineage: true, lineageLabel: ONE_LINEAGE, lineageWhy: oneLineageDecl.get(e.declared.id).lineageWhy } : {}) }, ...(declaredOk(e) ? { state: 'public', why: `declared public by design in .chandra-security.json (${e.declared.reason}), approved by ${(approvals.get(e.declared.id) || []).slice(0, 2).join(' and ')}; the scanner found: ${e.why}` } : {}) } : e));
      // DAST hook (2026-12-12): each entry's dynamic verdict; a verified-open entry reads as a gap whatever the static state
      inventory = annotateEntries(inventory, dynamic, { override: true });
      const entryCount = Number.isFinite(cov?.auth?.entryCount) ? cov.auth.entryCount : (inventory ? inventory.length : 0);
      const states = inventory && inventory.some(e => e.declared) ? inventory.reduce((m, e) => { m[e.state] = (m[e.state] || 0) + 1; return m; }, {})
        : cov?.auth?.stateCounts || (inventory || []).reduce((m, e) => { m[e.state] = (m[e.state] || 0) + 1; return m; }, {});
      const declaredCount = (inventory || []).filter(e => e.declared?.approved).length;
      const authzUnknown = states['authz-unknown'] || 0;
      const signals = cov?.surface?.signals || [];
      const ep = (k) => `${k} entry point${k === 1 ? '' : 's'}`;
      // round 22 (ruling 2): valid only for the same code, the same inventory and the same scan options
      const hashOk = !!(confirmation && !confirmation.reset && cov?.codeHash && confirmation.codeHash === cov.codeHash && cov.inventoryHash && confirmation.inventoryHash === cov.inventoryHash && cov.optionsHash && confirmation.optionsHash === cov.optionsHash && !ps.length);
      if (confirmation) confirmationOut = { by: confirmation.by, via: confirmation.via ?? null, at: confirmation.at, note: confirmation.note ?? null, codeHash: confirmation.codeHash, optionsHash: confirmation.optionsHash ?? null, entryCount: confirmation.entryCount, scanId: confirmation.scanId ?? null, reset: confirmation.reset || null, valid: hashOk, singleOperator: !!confirmation.singleOperator };
      const when = (t) => { try { return new Date(t).toISOString(); } catch { return String(t); } };
      const staleNote = confirmation && !hashOk ? ` An earlier confirmation by ${confirmation.by} (${when(confirmation.at)}) was reset: ${confirmation.reset?.why || 'it was given for different code, another inventory or other scan options'}, so the inventory must be confirmed again.` : '';
      if (wasScanned && cov && inventory && entryCount === 0) {
        const sig = signals.slice(0, 4).map(x => `${x.file}: ${x.why}`).join('; ');
        if (status === 'no-findings' || status === 'partially-assessed') {
          if (signals.length) { status = 'partial'; summary = `0 entry points were found, but the code has server signals (${sig}${signals.length > 4 ? '; ...' : ''}): this scanner did not recognise how the application receives requests, so access control was not assessed.`; }
          else { status = 'partially-assessed'; summary = '0 entry points were found and no server signal either. If this code serves requests, the scanner did not recognise how; nothing here is evidence that access control holds.'; }
        } else summary = `${summary} 0 entry points were found${signals.length ? ` although the code has server signals (${sig})` : ''}.`;
      } else if (status === 'no-findings') {
        if (!inventory) { status = 'partially-assessed'; summary = 'The scan recorded no inventory of entry points (an older scan): rescan before reading this as clean.'; }
        else if (states.gap || states.unknown || states.unmodelled || authzUnknown || states['unresolved-gate']) {
          // round 25 (ruling 1): authz-unknown entries (a record named by the request, not scoped to the caller) are not
          // assessed for access control: never clean, whatever was confirmed
          status = states.gap || states['unresolved-gate'] ? 'partial' : 'partially-assessed';
          // round 27: name where the uncleared entries are, so a reader sees which file holds them
          const where = (inventory || []).filter(e => ['gap', 'unknown', 'unmodelled', 'authz-unknown', 'unresolved-gate'].includes(e.state)).slice(0, 4).map(e => `${e.state} ${[e.method, e.path].filter(Boolean).join(' ')} at ${e.file}:${e.line}`.replace(/\s+/g, ' '));
          summary = `The inventory still holds ${[states.gap ? `${states.gap} gap(s) whose findings were triaged` : '', states['unresolved-gate'] ? `${states['unresolved-gate']} unresolved gate(s) (a gate from a missing file or a package the scanner cannot read)` : '', authzUnknown ? `${authzUnknown} authz-unknown (a signed-in caller names a record by id and no check ties it to the caller: authorization not assessed)` : '', states.unknown ? `${states.unknown} unknown` : '', states.unmodelled ? `${states.unmodelled} unmodelled` : ''].filter(Boolean).join(', ')} of ${ep(entryCount)}, so it cannot read as clean${confirmation ? ', whatever was confirmed' : ''}${where.length ? ` (${where.join('; ')})` : ''}.`;
        } else {
          const parts = [states.gated ? `${states.gated} gated` : '', states.public ? `${states.public} public by design (each with its reason${declaredCount ? `; ${declaredCount} declared in .chandra-security.json and approved by two admins` : ''})` : '', states.modelled ? `${states.modelled} listener(s) of a modelled app` : ''].filter(Boolean).join(', ');
          if (hashOk) {
            status = 'no-gaps-found';
            summary = `No gaps found in the confirmed inventory (${ep(entryCount)})${parts ? `: ${parts}` : ''}. ${confirmation.by} confirmed${confirmation.singleOperator ? ' (confirmed on a single-operator install: the shared local identity, not a named admin)' : ''} on ${when(confirmation.at)} that this inventory is complete, for this exact code (hash ${String(cov.codeHash).slice(0, 12)}).${structural.length ? ` ${structural.length} likely-safe shown.` : ''}${advisories.length ? ` ${advisories.length} advisory item(s) shown for information.` : ''}`;
          } else {
            status = 'inventory-needs-confirmation';
            summary = `No gaps found in the ${ep(entryCount)} this scan found${parts ? ` (${parts})` : ''}. A static scanner cannot prove this list is complete: an admin must check the inventory and confirm it before this control can read "no gaps found".${staleNote}${structural.length ? ` ${structural.length} likely-safe shown.` : ''}${advisories.length ? ` ${advisories.length} advisory item(s) shown for information.` : ''}`;
          }
        }
      }
      // round 30 (ruling 3): (a)(1) names every uncleared authz-unknown entry point, whatever the findings say: each is a
      // high result in CI, so "0 open critical/high" alone would read healthier than the inventory is
      if (s.id === '164.312(a)(1)' && wasScanned && inventory) {
        const az = inventory.filter(e => e.state === 'authz-unknown');
        const label = (e) => `${[e.method, e.path].filter(Boolean).join(' ')} at ${e.file}:${e.line}`.replace(/\s+/g, ' ');
        if (az.length && !az.every(e => summary.includes(label(e)))) {
          summary = summary.replace(/(\d+) open critical\/high in the main list/, (all, k) => `${k} open critical/high in the main list (plus ${az.length} uncleared authz-unknown entry point${az.length === 1 ? '' : 's'}, each high)`);
          summary = `${summary} Uncleared entry points: ${az.length} authz-unknown (a signed-in caller names a record by id and nothing ties it to the caller, so authorization was not assessed): ${az.slice(0, 8).map(label).join('; ')}${az.length > 8 ? '; ...' : ''}.`;
          if (status === 'no-findings') status = 'partially-assessed';
        }
      }
      if (confirmation && !hashOk && status !== 'inventory-needs-confirmation' && staleNote) summary = `${summary}${staleNote}`;
      if (oneLineageDecl.size) summary = `${summary} ${[...oneLineageDecl.values()].map(d => `${d.method} ${d.path} is declared public and was approved by ${d.approvedBy.join(' and ')}, but that is ${ONE_LINEAGE} (${String(d.lineageWhy || '').replace(`${ONE_LINEAGE}: `, '')}), so it keeps its scanned state`).join('; ')}.`;
      if (dynamic && wasScanned) summary = `${summary}${rowNote(dynamic, status)}`;   // DAST hook (2026-12-12)
    }
    // round 21b (ruling 1): every row says what was not analysed by policy (excluded, skipped), and why
    const notAnalysed = cov?.notAnalysed || [];
    if (notAnalysed.length && wasScanned && assessed) {
      const part = (g) => `${g.key === 'exclude list' ? `exclude list ${g.examples.join(', ')}` : `${g.counted || g.count} ${g.key}${g.examples.length ? ` (${g.examples.slice(0, 2).join(', ')}${(g.counted || g.count) > 2 ? ', ...' : ''})` : ''}`}`;
      summary = `${summary} Not analysed by policy (each listed with its reason): ${notAnalysed.slice(0, 6).map(part).join('; ')}${notAnalysed.length > 6 ? '; ...' : ''}.`;
    }
    const olCount = linked.filter(l => l.reviewState === 'one-lineage').length;
    if (olCount && wasScanned) summary = `${summary} ${olCount} decision(s) here were signed by two people of one administrator lineage (${ONE_LINEAGE}): they still count.`;
    const scanCtx = (s.id === '164.312(a)(1)' || s.id === '164.312(d)') ? { scanId, codeHash: cov?.codeHash ?? null, optionsHash: cov?.optionsHash ?? null, publicData: cov?.publicData ?? null, partialScan: ps } : {};
    const dyn = (s.id === '164.312(a)(1)' || s.id === '164.312(d)') && dynamic ? { dynamic: rowDynamic(dynamic) } : {};   // DAST hook (2026-12-12)
    return { id: s.id, name: s.name, implementationSpecs: s.specs, status, summary, inventory, ...scanCtx, ...dyn, ...(confirmationOut ? { confirmation: confirmationOut } : {}), notAnalysed, coverage: covered, likelySafeShown: structural.length, advisoriesShown: advisories.length, findings: all.sort((a, b) => (SEV[a.severity] ?? 9) - (SEV[b.severity] ?? 9) || String(a.file).localeCompare(String(b.file)) || a.line - b.line) };
  });
  return { spec: HIPAA_SPEC, disclaimer: HIPAA_SCAN_DISCLAIMER, observedAt: new Date(now).toISOString(), target: { kind: 'scanned-app', root: String(root || ''), label: `the scanned application at ${root} (its code findings), not this Chandra install` }, coverage: servedCoverageOf(cov), safeguards };
}
const SEV = { critical: 0, high: 1, medium: 2, low: 3 };
// round 24 (ruling 2): the scan's inventory hash (and its canonical form) is never served: a confirmation needs proof the
// person fetched every page, not an echo of a value the server hands out
function servedCoverageOf(cov) { if (!cov || typeof cov !== 'object') return cov ?? null; const { inventoryHash: _h, inventoryHashPrefix: _p, ...rest } = cov; return rest; }

/** The HIPAA section of an evidence pack. */
export function hipaaSection({ now = Date.now(), facts = observeControls() } = {}) {
  return { spec: HIPAA_SPEC, disclaimer: HIPAA_DISCLAIMER, observedAt: new Date(now).toISOString(), target: { kind: 'chandra-install', label: 'this Chandra install (the server on this computer and its own controls), not a scanned application' }, facts, safeguards: hipaaMapping(facts) };
}
