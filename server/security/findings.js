// Scan findings a person can triage (gauntlet r11 D6, 2026-12-11).
//
// security.scan results are stored by a stable fingerprint (scan root + rule + file + the code on the line, not the line
// number), so a triage decision survives edits that move code and every rescan. Each finding has a status — open,
// accepted risk, fixed, false positive — and a history of who changed it, when, and why. Accepting a risk or calling a
// finding false needs a reason. A finding marked fixed that a later scan still sees is reopened by the scanner (the
// claim is contradicted by evidence); one a later scan no longer sees, in a file it analysed, is marked not present.
// Findings the precision pass judges likely safe are stored and listed like any other (second review ruling: a filter
// may never hide a finding): they carry tier 'likely-safe', the filter's reason and the severity before it, and sort
// after the rest. Snippets of secret rules are masked before they are stored or served. Over HTTP every write is
// an admin write (server/mcp/auth.js ADMIN_API_ROUTES), so it leaves a chained signed admin_audit receipt.
// PLAIN holds a plain-language explanation of every rule for people who are not engineers.
import { randomUUID, randomBytes, createHash, sign as cryptoSign } from 'node:crypto';
import { signingKey } from '../fleet/receipts.js';
import { APPROVALS_SPEC, canonicalJson, findingKey, ciDecision } from './approvals-file.js';
import { Worker } from 'node:worker_threads';
import { resolve } from 'node:path';
import { db } from '../db.js';
import { RULE_BY_ID } from './rules.js';
import { safeSnippet, LIKELY_SAFE, isAdvisory } from './tier.js';
import { hipaaForScan } from './hipaa.js';
import { inventoryHashOf } from './scan.js';
import { dynamicBrief } from './dast/store.js';   // DAST hook (2026-12-12): dynamic evidence in the HIPAA rows
export { safeSnippet };

db.exec(`CREATE TABLE IF NOT EXISTS scan_runs (id TEXT PRIMARY KEY, root TEXT NOT NULL, started_at INTEGER NOT NULL, ms INTEGER, scanner_version TEXT,
  files INTEGER, findings INTEGER, suppressed INTEGER, counts TEXT, suppressed_list TEXT, notes TEXT, run_by TEXT, run_via TEXT)`);
db.exec(`CREATE TABLE IF NOT EXISTS scan_findings (fingerprint TEXT PRIMARY KEY, root TEXT NOT NULL, rule_id TEXT NOT NULL, severity TEXT NOT NULL,
  file TEXT NOT NULL, line INTEGER NOT NULL, message TEXT, snippet TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, last_run_id TEXT,
  present INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'open', status_note TEXT, status_by TEXT, status_via TEXT, status_at INTEGER)`);
db.exec(`CREATE TABLE IF NOT EXISTS scan_finding_events (id INTEGER PRIMARY KEY AUTOINCREMENT, fingerprint TEXT NOT NULL, from_status TEXT, to_status TEXT NOT NULL,
  note TEXT, by TEXT NOT NULL, via TEXT, at INTEGER NOT NULL)`);
db.exec('CREATE INDEX IF NOT EXISTS scan_findings_root ON scan_findings (root, status)');
db.exec('CREATE INDEX IF NOT EXISTS scan_finding_events_fp ON scan_finding_events (fingerprint, id)');
// tier columns (second review): scan_runs.suppressed / suppressed_list now hold the likely-safe count and list
for (const col of ['tier TEXT', 'tier_reason TEXT', 'original_severity TEXT']) { try { db.exec(`ALTER TABLE scan_findings ADD COLUMN ${col}`); } catch { /* already there */ } }
// rows stored as 'suppressed' by the first review round are put back in the list, in the likely-safe tier
db.exec(`UPDATE scan_findings SET tier = '${LIKELY_SAFE}', tier_reason = COALESCE(tier_reason, status_note), status = 'open' WHERE status = 'suppressed'`);
// round 18: a second reviewer for burying a critical/high, and the skipped-file list of each run
for (const col of ['review_state TEXT', 'confirmed_by TEXT', 'confirmed_via TEXT', 'confirmed_at INTEGER', 'confirm_note TEXT', 'sink_key TEXT', 'sink_site TEXT', 'sink_shape TEXT']) { try { db.exec(`ALTER TABLE scan_findings ADD COLUMN ${col}`); } catch { /* already there */ } }
for (const col of ['skipped_count INTEGER', 'skipped_list TEXT', 'skipped_by_reason TEXT', 'coverage TEXT']) { try { db.exec(`ALTER TABLE scan_runs ADD COLUMN ${col}`); } catch { /* already there */ } }
// round 21 (ruling 1): an admin confirms that a scan's inventory of entry points is complete, for that scan's code hash.
// A later scan with a different code hash resets the confirmation (reset_at / reset_scan), and a reset one never revives.
db.exec(`CREATE TABLE IF NOT EXISTS scan_inventory_confirmations (id TEXT PRIMARY KEY, root TEXT NOT NULL, scan_id TEXT NOT NULL, code_hash TEXT NOT NULL,
  entry_count INTEGER NOT NULL, note TEXT, by TEXT NOT NULL, via TEXT, at INTEGER NOT NULL, reset_at INTEGER, reset_scan TEXT, reset_why TEXT)`);
db.exec('CREATE INDEX IF NOT EXISTS scan_inventory_confirmations_root ON scan_inventory_confirmations (root, at)');
// round 21b (ruling 2): a confirmation given by the shared local identity on a single-operator install says so
try { db.exec('ALTER TABLE scan_inventory_confirmations ADD COLUMN single_operator INTEGER'); } catch { /* already there */ }
// round 22 (ruling 2): a confirmation binds to the inventory and the scan options too, not only the code
for (const col of ['inventory_hash TEXT', 'options_hash TEXT']) { try { db.exec(`ALTER TABLE scan_inventory_confirmations ADD COLUMN ${col}`); } catch { /* already there */ } }
// round 24 (ruling 2): which entries of which scan each principal was served ([start_idx, end_idx) of the stored list)
db.exec(`CREATE TABLE IF NOT EXISTS scan_inventory_fetches (root TEXT NOT NULL, scan_id TEXT NOT NULL, principal TEXT NOT NULL, start_idx INTEGER NOT NULL, end_idx INTEGER NOT NULL,
  at INTEGER NOT NULL, PRIMARY KEY (root, scan_id, principal, start_idx, end_idx))`);
// round 25 (ruling 3): approvals of entries declared public by design (two different named admins make one count)
db.exec(`CREATE TABLE IF NOT EXISTS scan_public_entry_approvals (root TEXT NOT NULL, entry_id TEXT NOT NULL, by TEXT NOT NULL, by_canon TEXT NOT NULL, via TEXT,
  note TEXT, at INTEGER NOT NULL, PRIMARY KEY (root, entry_id, by_canon))`);
// round 26 (ruling 2): an approval holds the code hash of the entries it was given for (resolved handler + middleware
// chain); a rescan with a different hash moves it to the reset history with the reason, so it never revives
try { db.exec('ALTER TABLE scan_public_entry_approvals ADD COLUMN bind TEXT'); } catch { /* already there */ }
db.exec(`CREATE TABLE IF NOT EXISTS scan_public_entry_approval_resets (root TEXT NOT NULL, entry_id TEXT NOT NULL, by TEXT NOT NULL, by_canon TEXT NOT NULL, via TEXT,
  note TEXT, at INTEGER NOT NULL, bind TEXT, reset_at INTEGER NOT NULL, reset_scan TEXT, reset_why TEXT NOT NULL)`);
// round 26 (ruling 2): a person's triage of a route finding is bound to that route's code too (bind_hash: the entry's
// hash in the last scan; status_bind: the hash when the person decided)
for (const col of ['bind_hash TEXT', 'status_bind TEXT', 'status_minted TEXT', 'confirmed_minted TEXT']) { try { db.exec(`ALTER TABLE scan_findings ADD COLUMN ${col}`); } catch { /* already there */ } }
try { db.exec('ALTER TABLE scan_public_entry_approvals ADD COLUMN minted_chain TEXT'); } catch { /* already there */ }
export const ROUTE_CHANGED = 'the route changed since approval';
// round 28 (ruling 1): the Google account of a sign-off ({ sub, email, name }), the reason two sign-offs are one lineage,
// and the nonces the panel is issued for Google sign-ins (single use, bound to one sign-off)
for (const col of ['status_google TEXT', 'confirmed_google TEXT', 'lineage_why TEXT']) { try { db.exec(`ALTER TABLE scan_findings ADD COLUMN ${col}`); } catch { /* already there */ } }
try { db.exec('ALTER TABLE scan_public_entry_approvals ADD COLUMN google TEXT'); } catch { /* already there */ }
db.exec(`CREATE TABLE IF NOT EXISTS scan_signoff_nonces (nonce_hash TEXT PRIMARY KEY, binding TEXT NOT NULL, by TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER)`);
// every confirmation made before this rule was two local people: one administrator lineage, so it no longer takes a
// critical or high out of the count (it stays listed, labelled, until someone independent confirms)
db.exec(`UPDATE scan_findings SET review_state = 'one-lineage', lineage_why = COALESCE(lineage_why, 'confirmed before round 28 by two people of this install: ${ONE_LINEAGE}') WHERE review_state = 'confirmed' AND confirmed_google IS NULL AND status_google IS NULL`);
// round 29 (ruling 1): a confirmation made through a Google account with no bound person (before this rule) is one
// lineage: it stays listed, labelled, and counted until a bound, independent person confirms
db.exec(`UPDATE scan_findings SET review_state = 'one-lineage', lineage_why = COALESCE(lineage_why, '${ONE_LINEAGE}: confirmed before round 29 through a Google account that no named person was bound to') WHERE review_state = 'confirmed'
  AND ((status_google IS NOT NULL AND status_google NOT LIKE '%"person":%') OR (confirmed_google IS NOT NULL AND confirmed_google NOT LIKE '%"person":%'))`);
// round 29 (ruling 3): when each folder's approvals were last exported for CI (a decision made later is not in CI yet)
db.exec('CREATE TABLE IF NOT EXISTS scan_approval_exports (root TEXT NOT NULL, at INTEGER NOT NULL, scan_id TEXT, by TEXT)');
db.exec('CREATE INDEX IF NOT EXISTS scan_approval_exports_root ON scan_approval_exports (root, at)');
// a critical/high buried by one person before this rule existed goes back to "pending second review" (still counted)
db.exec(`UPDATE scan_findings SET review_state = 'pending' WHERE review_state IS NULL AND status IN ('false_positive', 'accepted_risk')
  AND (severity IN ('critical', 'high') OR original_severity IN ('critical', 'high'))`);

export const FINDING_STATUSES = [
  { id: 'open', label: 'Open', help: 'Not looked at yet, or still needs fixing.' },
  { id: 'accepted_risk', label: 'Accepted risk', help: 'Real, but we have decided to live with it. Say why.' },
  { id: 'fixed', label: 'Fixed', help: 'The code was changed. If the next scan still sees it, it reopens by itself.' },
  { id: 'false_positive', label: 'False positive', help: 'Not actually a problem here. Say why, so the next person understands.' },
];
const STATUS_IDS = FINDING_STATUSES.map(s => s.id);
export const MAX_NOTE = 2000;
// round 18: the auditor buried a critical with 'template is an internal enum value'-style reasons of 8 characters
export const MIN_REASON = 20;
const NEEDS_REASON = new Set(['accepted_risk', 'false_positive']);
/** Statuses that take a finding out of the headline count: for a critical or high, a second, different admin must confirm. */
const BURY = NEEDS_REASON;
const SERIOUS = new Set(['critical', 'high']);

import { IGNORABLE, nameSkeleton, canonicalPrincipal, isNamedPrincipal, signOffConflict, sameLineage, ONE_LINEAGE, googleSignOffConflict, localAfterGoogleConflict } from './principal.js';
import { googleOidcConfig, googlePersonOf, NO_SIGNERS_WHY } from './google-oidc.js';
// round 27 (ruling 1): the minting chain of the token each sign-off was made with (JSON list of user ids)
const chainText = (c) => (Array.isArray(c) && c.length ? JSON.stringify(c.slice(0, 16).map(x => String(x).slice(0, 120))) : null);
const chainOf = (j) => { try { const a = JSON.parse(j || '[]'); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };
export { nameSkeleton, canonicalPrincipal, isNamedPrincipal };
/**
 * Round 25 (ruling 4): whose inventory fetches these are. Two names count as the same person only when their confusable
 * skeleton AND their exact form (NFKC, trimmed, case kept) agree, so a look-alike ('dr.l' + Cyrillic e + 'e') or an
 * upper-case 'DR.LEE' has fetches of its own and never adds to dr.lee's. Every shared identity stays one principal.
 */
export function fetchPrincipal(by) {
  const canon = canonicalPrincipal(by);
  if (canon.startsWith('shared:')) return canon;
  return `${canon}\u0000${String(by ?? '').replace(IGNORABLE, '').normalize('NFKC').trim()}`;
}

/** Review r18: a reason must carry words, not padding: >= MIN_REASON characters once spaces and runs of one character
 *  are removed, and at least 8 different characters ('....................' and 'x x x x …' are refused). */
export function reasonProblem(note) {
  const t = String(note ?? '').normalize('NFKC');
  const compact = t.replace(/\s+/g, '').replace(/(.)\1{2,}/gu, '$1');
  const distinct = new Set(t.replace(/\s+/g, '').toLowerCase()).size;
  return compact.length >= MIN_REASON && distinct >= 8 ? null : `needs a reason of at least ${MIN_REASON} real characters (spaces, padding and repeated characters do not count), so the next person knows why`;
}
export const PENDING_LABEL = 'pending second review';
const SEV_RANK = { critical: 0, high: 1, medium: 2, low: 3 };

const P = (what, risk, fix) => ({ what, risk, fix });
/** Plain-language text for every rule: what it means, what could happen, what to do. */
export const PLAIN = {
  'js/sql-injection': P('Text typed by a visitor is pasted straight into a database command.', 'Someone could read, change or delete data they should never see, such as other people\'s records or passwords.', 'Ask a developer to pass the value to the database as a separate parameter instead of pasting it into the command.'),
  'js/nosql-injection': P('A value sent by a visitor is used directly as a database search filter.', 'A crafted value can change what the search matches, for example logging in without the right password.', 'Have a developer check the value is plain text or a number before it is used in the search.'),
  'js/command-injection': P('Text from a visitor ends up in a command the server runs on its own computer.', 'An attacker could run any program on the server and take it over completely.', 'Have a developer remove the command or pass values as a fixed list of arguments with no shell, and only allow known values.'),
  'js/path-traversal': P('A visitor\'s input decides which file on the server is opened, written or sent back.', 'Someone could read private files (passwords, keys, other customers\' data) or overwrite important ones.', 'Have a developer keep file names to a fixed folder and reject anything containing "..", slashes or unexpected names.'),
  'js/ssrf': P('A visitor can choose the web address the server itself goes and fetches.', 'The server can be tricked into reaching internal systems that are not meant to be public, such as cloud metadata with keys.', 'Have a developer allow only a short list of approved addresses and block private network ranges.'),
  'js/code-injection': P('Text from a visitor is run as program code by the server.', 'Anyone who can send that text can make the server do anything at all, including stealing every piece of data.', 'Have a developer replace this with a safe parser or a fixed list of allowed operations. This is usually urgent.'),
  'js/unsafe-eval': P('The program builds instructions as text and then runs them.', 'If any part of that text can ever come from outside, it becomes a way to run an attacker\'s instructions.', 'Have a developer replace the dynamic evaluation with ordinary code or a lookup table.'),
  'js/reflected-xss': P('Something a visitor sends is shown back on a web page without being made safe first.', 'A malicious link could run its own script in another user\'s browser and act as them or steal their session.', 'Have a developer escape the value before showing it, or send it as data instead of as a page.'),
  'js/dom-xss': P('A web page inserts text into itself as live page content rather than as plain text.', 'If that text can contain markup from someone else, it can run scripts in the user\'s browser.', 'Have a developer show the text as plain text, or clean it with a trusted sanitiser first.'),
  'js/open-redirect': P('A visitor can choose where the site sends people after a click or a login.', 'Attackers can send convincing links that start on your site and land on a fake one that steals passwords.', 'Have a developer only allow redirects to pages on your own site or a short approved list.'),
  'js/xxe': P('The server reads XML documents in a mode that can follow links inside them.', 'A crafted document could make the server reveal its own files or contact internal systems.', 'Have a developer switch off external entities and document type definitions in the XML reader.'),
  'js/hardcoded-secret': P('A password, key or token is written directly into the program\'s source code.', 'Anyone who can see the code (including past copies) can use that secret to get in.', 'Move the secret to a protected setting, then change (rotate) the secret, because the old one must be treated as leaked.'),
  'js/high-entropy-secret': P('A long random-looking value with a secret-sounding name is written into the code.', 'If it really is a key or password, anyone who sees the code can use it.', 'Check whether it is a real secret. If it is, move it to a protected setting and change it.'),
  'config/hardcoded-credential': P('A settings file contains a password or key written out in plain text.', 'Anyone who can read the settings file or its history can use that password or key.', 'Replace it with a reference to a protected setting and change the password or key.'),
  'jwt/none-algorithm': P('Login tokens are accepted even when they carry no signature at all.', 'Anyone can make up a token and log in as any user, including an administrator.', 'Have a developer allow only the one signing method the site actually uses. This is urgent.'),
  'jwt/weak-secret': P('Login tokens are signed with a short password written into the code.', 'Someone could guess the password and then make valid login tokens for any account.', 'Have a developer use a long random secret kept in protected settings, and sign everyone out once it changes.'),
  'jwt/no-algorithm-pin': P('When the server checks a login token, it lets the token say how it should be checked.', 'With some libraries this lets an attacker forge a token that the server accepts.', 'Have a developer state the exact signing method when checking tokens.'),
  'jwt/ignore-expiration': P('Login tokens keep working after they were supposed to expire.', 'A stolen or old token can be used forever.', 'Have a developer remove the setting that ignores expiry and refresh tokens instead.'),
  'js/weak-hash': P('An old fingerprinting method (MD5 or SHA-1) is used.', 'If it protects passwords or proves something was not changed, it can be broken with ordinary computers.', 'Use a modern method: SHA-256 for checking files, and a password hashing method such as bcrypt or argon2 for passwords.'),
  'js/cors-wildcard': P('The server tells browsers that any website may call it.', 'Other websites a user visits could read data from your service in that user\'s name.', 'List only the websites that really need access.'),
  'js/cors-reflected-origin': P('The server tells browsers that whichever website is asking may call it, by repeating that website\'s own address back.', 'Any website a signed-in user visits could read their data from your service, as if it were your own site.', 'Have a developer compare the asking website with a short fixed list and only allow the ones on it.'),
  'js/prototype-pollution': P('A name sent by a visitor is used to write into the program’s own data structures.', 'A crafted name can change how every part of the program behaves, which can bypass checks or crash the service.', 'Have a developer refuse special names such as __proto__ and constructor, or store visitor-named data in a Map.'),
  'js/directory-listing': P('A folder on the web server shows a list of every file inside it.', 'Visitors can browse and download files nobody meant to publish, such as backups or keys.', 'Turn off the folder listing and serve only the specific files that should be public.'),
  'express/missing-auth': P('A web address that changes data can be used without logging in.', 'Anyone on the internet could make those changes, for example altering or deleting records.', 'Have a developer add the login check to this address, or confirm in writing that it is meant to be public.'),
  'deps/vulnerable-dependency': P('The project uses a version of an outside package with a published security problem.', 'Attackers know about published problems and look for sites still using the old version.', 'Update the package to the fixed version named in the finding, then re-run the tests.'),
};
Object.assign(PLAIN, {
  'tls/verification-disabled': P('A connection is set up to skip checking the other side\'s security certificate.', 'Anyone on the network path can pretend to be the other side, then read or change the data, including patient records.', 'Have a developer turn certificate checks back on and, for a private server, add its certificate authority instead.'),
  'tls/disabled': P('A database or service connection is configured with encryption turned off.', 'Records travel across the network in plain text where they can be read or changed.', 'Require encrypted (TLS) connections in the connection settings.'),
  'tls/plaintext-http': P('The program talks to another server over plain http:// instead of https://.', 'Anyone on the network path can read or change what is sent, which matters most when it is patient data.', 'Switch the address to https:// and make sure the other server supports it.'),
  'iac/public-storage': P('A cloud storage bucket is set to public.', 'Anyone on the internet can list and download what is stored there.', 'Make the bucket private and share single files with expiring links.'),
  'iac/public-database': P('A cloud database is reachable from the whole internet.', 'Attackers can try passwords and known weaknesses against it directly.', 'Put the database on a private network only the application can reach.'),
  'iac/unencrypted-storage': P('Cloud storage is created without encryption at rest.', 'A copied disk or backup can be read by whoever gets it.', 'Turn on encryption at rest for the storage.'),
  'iac/open-ingress': P('A firewall rule lets the whole internet connect.', 'Services meant to be private can be reached and attacked by anyone.', 'Limit the rule to the addresses that need it.'),
  'iac/privileged-container': P('A container is given full control of the computer it runs on.', 'If the app is broken into, the attacker controls the whole machine and every other container on it.', 'Remove privileged mode and run the container as a normal user.'),
  'iac/host-path-mount': P('A container is given direct access to files on the machine it runs on.', 'If the app is broken into, the attacker can read or change the machine itself, or every other container on it.', 'Remove the host folder mount and use a storage volume or a secret instead.'),
  'iac/unpinned-image': P('A container is built from an image tagged "latest" or with no version.', 'A changed or compromised image can slip into the next build without anyone noticing.', 'Pin the image to an exact version or digest.'),
  'iac/actions-expression-injection': P('A build pipeline step pastes text from a pull request or issue straight into a command.', 'Anyone who opens a pull request can run commands in your pipeline and steal its secrets.', 'Have a developer pass the text through an environment variable instead of pasting it into the command.'),
  'iac/actions-untrusted-checkout': P('A privileged build pipeline runs code from an outside pull request.', 'Outside code can run with the pipeline\'s write access and secrets.', 'Run outside pull requests in a separate pipeline without secrets.'),
  // round 20
  'iac/root-container': P('A container runs as the all-powerful "root" user.', 'If the app is broken into, the attacker has full control inside the container and is a short step from the machine under it.', 'Run the container as a normal, non-root user.'),
  'iac/exposed-service': P('A database or patient-data service is opened to the outside of the cluster.', 'Anyone who can reach the address can try to log in or attack it directly.', 'Keep the service internal to the cluster, or limit who may connect.'),
  'iac/public-network-access': P('A cloud storage service is open to connections from the whole internet.', 'Anyone can try to reach the stored data directly; only its firewall rules stand in the way.', 'Turn off public network access and connect through a private network.'),
  'iac/remote-script': P('Building the app downloads a script from the internet and runs it unchecked.', 'Whoever controls that web address can put any code into the app.', 'Download the script, check it against a known fingerprint, then run it.'),
  'iac/remote-add': P('Building the app downloads a file from the internet without checking it.', 'A changed or tampered download can end up inside the app unnoticed.', 'Check the download against a known fingerprint (checksum).'),
  'tls/weak-protocol': P('A service still accepts old, retired encryption versions (TLS 1.0 or 1.1).', 'Old versions have known weaknesses, so data in transit is less well protected.', 'Require TLS 1.2 or newer.'),
  'template/unescaped-output': P('A web page template prints a value as raw HTML.', 'If the value can contain markup from someone else, it can run scripts in other users\' browsers.', 'Use the template\'s escaping tag, or clean the HTML with a trusted sanitiser.'),
  'git/secret-in-history': P('A password or key was removed from the code, but it is still stored in the project\'s history.', 'Anyone with a copy of the project can dig it out and use it.', 'Change (rotate) the secret now; removing it from the code does not stop it working.'),
  // round 25
  'express/tenant-from-request': P('A signed-in user can say which clinic’s records they want, and the server believes them.', 'Any staff member of one clinic can read or change another clinic’s patient records.', 'Have a developer take the clinic from the signed-in user, never from the address or form.'),
  'express/csrf': P('A page that changes data trusts the login cookie alone.', 'Another website can make a signed-in user’s browser change data without the user knowing.', 'Have a developer add a CSRF token check or set the login cookie to SameSite=strict.'),
  'js/unsafe-upload': P('File uploads accept any file, of any size, or keep the name the uploader chose, or land in a public folder.', 'Someone could upload a web page or script that is then served to other users, overwrite files, or fill the disk.', 'Have a developer store uploads outside the public folder under a random name, with a type list and a size limit.'),
  'js/weak-random': P('A secret code (a reset, invite or session token) is made with a predictable random number.', 'Someone could guess the code and take over the account it was meant for.', 'Have a developer use the system’s secure random generator (crypto.randomBytes).'),
  'js/insecure-secret-compare': P('A key sent by a caller is compared with the server’s key in a weak way.', 'If the server’s key is not set, callers who send nothing may get in; a careless compare can also leak the key bit by bit.', 'Have a developer refuse to start without the key and compare keys with a constant-time function.'),
  'py/unsafe-deserialization': P('The program turns stored or received bytes back into live objects in an unsafe way.', 'A crafted file or message can make the server run any code.', 'Use a data-only format such as JSON, or a safe loader.'),
  // round 30
  'py/weak-random': P('A secret code (a password reset, sign-up check or session token) is made with a predictable random number.', 'Someone could guess or work out the code and take over the account it was meant for.', 'Have a developer use Python’s secrets module (secrets.token_urlsafe) and make the code expire.'),
  'py/mass-assignment': P('A page that saves a record copies every field the user sends onto it, whatever the field is.', 'A user can change fields they should never touch, such as their own role, the record’s owner or an admin flag.', 'Have a developer copy only a fixed list of allowed fields, or check the input against a schema.'),
  'py/csrf': P('A page that changes data has its cross-site protection switched off and trusts the login cookie alone.', 'Another website can make a signed-in user’s browser change or delete data without the user knowing.', 'Have a developer remove the csrf_exempt marker and send the protection token, or use a bearer token for this endpoint.'),
});
for (const p of ['go', 'java']) PLAIN[`${p}/unsafe-deserialization`] = PLAIN['py/unsafe-deserialization'];
// Python / Go / Java rules mean the same as the JavaScript rule with the same suffix
for (const p of ['py', 'go', 'java']) for (const k of ['sql-injection', 'command-injection', 'code-injection', 'unsafe-eval', 'weak-hash', 'ssrf', 'path-traversal']) PLAIN[`${p}/${k}`] = PLAIN[`js/${k}`];
for (const p of ['py', 'go', 'java']) PLAIN[`${p}/missing-auth`] = PLAIN['express/missing-auth'];
/** Plain text of a rule; py/go/java rules share the JavaScript rule's text by suffix. */
export const plainOf = (ruleId) => PLAIN[ruleId] || PLAIN[`js/${String(ruleId || '').split('/').pop()}`] || null;
const GENERIC = P('The scanner flagged this line as a possible security weakness.', 'Depending on how the code is used, it could let someone do something they should not.', 'Ask a developer to review this line and record what they decide.');

const now = () => Date.now();
const normRoot = r => resolve(String(r)).replace(/\\/g, '/').toLowerCase();
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });
/**
 * Stable id: root + rule + file + the code on the line, plus the occurrence number when the same code appears more than
 * once in a file (review 2026-12-11: two identical lines collapsed into one finding and shared one decision).
 * Occurrence 0 keeps the original form, so ids stored before this change still match.
 */
export function fingerprintOf(root, f, occurrence = 0) {
  return createHash('sha256').update(`${normRoot(root)}|${f.ruleId}|${f.file}|${String(f.snippet || '').replace(/\s+/g, ' ').trim()}${occurrence ? `|#${occurrence}` : ''}`).digest('hex').slice(0, 20);
}
/** Round 29 (ruling 3): when this folder's approvals were last exported for CI (memoised; updated by exportApprovals). */
const exportedAt = new Map();
function lastExportAt(root) {
  const k = normRoot(root);
  if (!exportedAt.has(k)) exportedAt.set(k, db.prepare('SELECT MAX(at) AS at FROM scan_approval_exports WHERE root = ?').get(k)?.at ?? null);
  return exportedAt.get(k);
}
export const NOT_IN_CI = 'confirmed on dashboard; not applied in CI';
/**
 * Round 29 (ruling 3): does CI apply this triage decision? null for an open or fixed finding, or one still pending.
 * Otherwise { applies, why }: the same rule the CLI uses (approvals-file.js ciDecision), and a decision made after the
 * last export is not in CI until approvals are exported again.
 */
function ciStateOf(r) {
  if (r.status !== 'accepted_risk' && r.status !== 'false_positive') return null;
  if (r.review_state === 'pending' || r.review_state === 'one-lineage') return null;
  const needsTwo = SERIOUS.has(r.severity) || SERIOUS.has(r.original_severity) || r.present === 2;
  const cd = ciDecision({ kind: 'finding', needsTwo, independent: needsTwo ? r.review_state === 'confirmed' : null, signers: [r.status_by, ...(r.confirmed_by ? [r.confirmed_by] : [])] });
  if (!cd.ok) return { applies: false, why: `${NOT_IN_CI}: ${cd.why}` };
  const last = lastExportAt(r.root), decided = Math.max(r.status_at || 0, r.confirmed_at || 0);
  if (last == null || last < decided) return { applies: false, why: `${NOT_IN_CI} until approvals are exported again (${last == null ? 'they were never exported for this folder' : 'the last export is older than this decision'})` };
  return { applies: true, why: null };
}
function view(r) {
  if (!r) return null;
  const rule = RULE_BY_ID.get(r.rule_id);
  const ci = ciStateOf(r);
  const baseLabel = r.review_state === 'confirmed' ? `confirmed by ${r.confirmed_by} after ${r.status_by} asked` : '';
  return {
    fingerprint: r.fingerprint, root: r.root, ruleId: r.rule_id, ruleName: rule?.name || r.rule_id, cwe: rule?.cwe || null, severity: r.severity,
    file: r.file, line: r.line, message: r.message, snippet: safeSnippet(r.rule_id, r.snippet), tier: r.tier || 'primary', advisory: isAdvisory({ ruleId: r.rule_id, message: r.message, tier: r.tier }), likelySafeBecause: r.tier === LIKELY_SAFE ? r.tier_reason : null, originalSeverity: r.original_severity || r.severity, help: rule?.help || null, plain: plainOf(r.rule_id) || GENERIC,
    firstSeen: r.first_seen, lastSeen: r.last_seen, lastRunId: r.last_run_id, present: !!r.present,
    status: r.status, statusNote: r.status_note, statusBy: r.status_by, statusVia: r.status_via, statusAt: r.status_at,
    reviewState: r.review_state || null, confirmedBy: r.confirmed_by || null, confirmedVia: r.confirmed_via || null, confirmedAt: r.confirmed_at || null, confirmNote: r.confirm_note || null,
    statusGoogle: jsonOf(r.status_google), confirmedGoogle: jsonOf(r.confirmed_google),
    independent: r.review_state === 'confirmed' ? true : r.review_state === 'one-lineage' ? false : null,
    lineageLabel: r.review_state === 'one-lineage' ? ONE_LINEAGE : null, lineageWhy: r.review_state === 'one-lineage' ? (r.lineage_why || ONE_LINEAGE) : null,
    reviewLabel: r.review_state === 'one-lineage' ? `${ONE_LINEAGE}: ${r.status_by || 'one admin'} and ${r.confirmed_by || 'a second admin'} signed it, but ${String(r.lineage_why || '').replace(`${ONE_LINEAGE}: `, '') || 'they are one administrator lineage'}. It stays in the open count until someone independent of that lineage (a Google-verified signer) confirms` : r.review_state === 'pending' ? (r.status === 'fixed' ? `${PENDING_LABEL}: ${r.status_by || 'one admin'} says it is fixed; it stays in the open count until a rescan that covers ${r.file} no longer finds it, or a different named admin confirms` : `${PENDING_LABEL}: ${r.status_by || 'one admin'} asked for this; it stays in the open count until a different named admin confirms`) : r.review_state === 'rescan-verified' ? `a rescan that covered ${r.file} no longer finds it` : ci && !ci.applies ? `${baseLabel ? `${baseLabel}; ` : ''}${ci.why}` : baseLabel,
    ciApplies: ci ? ci.applies : null, ciNote: ci && !ci.applies ? ci.why : null,
    counted: !!r.present && (r.status === 'open' || r.review_state === 'pending' || r.review_state === 'one-lineage'),
    gonePending: r.present === 2,
    goneLabel: r.present === 2 ? 'not present in the last scan only because a sanitizer now ranks the line likely safe: it stays counted until two different named admins close it' : '',
  };
}
const jsonOf = (t) => { if (!t) return null; try { return JSON.parse(t); } catch { return null; } };
const googleText = (g) => (g && g.sub ? JSON.stringify({ sub: String(g.sub).slice(0, 255), email: g.email ? String(g.email).slice(0, 200) : null, name: g.name ? String(g.name).slice(0, 80) : null,
  ...(g.person ? { person: String(g.person).slice(0, 80) } : {}), ...(g.carrier ? { carrier: { by: g.carrier.by == null ? null : String(g.carrier.by).slice(0, 120), chain: (Array.isArray(g.carrier.chain) ? g.carrier.chain : []).slice(0, 16).map(x => String(x).slice(0, 120)), introducer: g.carrier.introducer == null ? null : String(g.carrier.introducer).slice(0, 120) } } : {}) }) : null);
/**
 * Round 29 (ruling 1): make a Google sign-off's identity whole before it counts. The person comes from the owner's
 * GOOGLE_OIDC_SIGNERS binding (never from the caller), the carrier from the token that relayed the request, and the
 * introducer from the admin the nonce was issued to. Refused (409) when no account is bound on this install, when this
 * one is not, or when its person carried it in or is in the carrier's lineage.
 */
function googleIdentity(google, { carrier = null, introducer = null } = {}) {
  if (!googleOidcConfig().signers.size) throw err(NO_SIGNERS_WHY, 409);
  const person = googlePersonOf(google.sub);
  const g = { sub: String(google.sub), email: google.email ?? null, name: google.name ?? null, person, carrier: { by: carrier?.by ?? null, chain: Array.isArray(carrier?.chain) ? carrier.chain : [], introducer: introducer ?? null } };
  if (!person) throw err(`Google sign-off refused: the Google account ${g.email || g.sub} is not bound to a named person on this install (the owner binds accounts in GOOGLE_OIDC_SIGNERS="<sub>=<Name>")`, 409);
  const why = googleSignOffConflict({ google: g });
  if (why) throw err(`Google sign-off refused: ${why}`, 409);
  return g;
}
const event = (fp, from, to, note, by, via, at) => db.prepare('INSERT INTO scan_finding_events (fingerprint, from_status, to_status, note, by, via, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
  .run(fp, from, to, note == null ? null : String(note).slice(0, MAX_NOTE), String(by).slice(0, 120), via == null ? null : String(via).slice(0, 60), at);

/** Store one scanRepo() result. Returns the run summary. */
export function recordScan(root, result, { by = 'scanner', via = null, at = now() } = {}) {
  const rootN = normRoot(root);
  const id = 'scan-' + randomUUID().slice(0, 12);
  const seen = new Set();
  let stored = 0, likely = 0;
  const all = result.findings || [];
  const likelyList = all.filter(f => f.tier === LIKELY_SAFE);
  const tx = db.transaction(() => {
    db.prepare(`INSERT INTO scan_runs (id, root, started_at, ms, scanner_version, files, findings, suppressed, counts, suppressed_list, notes, run_by, run_via)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, rootN, at, result.stats?.ms ?? null, result.sarif?.runs?.[0]?.tool?.driver?.version ?? null,
      result.stats?.filesScanned ?? null, all.length, likelyList.length, JSON.stringify(result.counts || {}),
      JSON.stringify(likelyList.slice(0, 300).map(f => ({ ruleId: f.ruleId, file: f.file, line: f.line, because: f.likelySafeBecause }))),
      JSON.stringify((result.notes || []).slice(0, 20)), String(by).slice(0, 120), via);
    const skipped = Array.isArray(result.skipped) ? result.skipped : [];
    db.prepare('UPDATE scan_runs SET skipped_count = ?, skipped_list = ?, skipped_by_reason = ?, coverage = ? WHERE id = ?').run(result.stats?.filesSkipped?.total ?? skipped.length,
      JSON.stringify(skipped.slice(0, 2000).map(x => ({ file: x.file, reason: x.reason }))), JSON.stringify(result.stats?.filesSkipped?.byReason || {}), result.coverage ? JSON.stringify(result.coverage) : null, id);
    // round 26 (ruling 2): the code hash of the route each finding sits on (its resolved handler and middleware chain)
    const bindAt = new Map(); for (const e of result.coverage?.auth?.entries || []) if (e.bind) bindAt.set(`${e.file}:${e.line}`, e.bind);
    const items = [...all].sort((a, b) => String(a.file).localeCompare(String(b.file)) || (a.line || 0) - (b.line || 0));
    const occ = new Map();
    for (const f of items) {
      const base = fingerprintOf(root, f);
      const n = occ.get(base) || 0; occ.set(base, n + 1);
      const fp = n ? fingerprintOf(root, f, n) : base;
      if (seen.has(fp)) continue;
      seen.add(fp); stored++;
      const isLikely = f.tier === LIKELY_SAFE; if (isLikely) likely++;
      const tier = isLikely ? LIKELY_SAFE : null, reason = isLikely ? String(f.likelySafeBecause || '') : null, orig = f.originalSeverity || f.severity || 'medium';
      const snippet = safeSnippet(f.ruleId, f.snippet);
      const old = db.prepare('SELECT status, status_bind FROM scan_findings WHERE fingerprint = ?').get(fp);
      const bind = f.bind ?? bindAt.get(`${f.file}:${f.line}`) ?? null;   // round 28: the enclosing route / function / file
      if (!old) {
        db.prepare(`INSERT INTO scan_findings (fingerprint, root, rule_id, severity, file, line, message, snippet, first_seen, last_seen, last_run_id, present, status, tier, tier_reason, original_severity, sink_key, sink_site, sink_shape)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'open', ?, ?, ?, ?, ?, ?)`).run(fp, rootN, f.ruleId, f.severity || 'medium', f.file, f.line, String(f.message || '').slice(0, 500), snippet, at, at, id, tier, reason, orig, f.sinkKey ?? null, f.sinkSite ?? null, f.sinkShape ?? null);
        db.prepare('UPDATE scan_findings SET bind_hash = ? WHERE fingerprint = ?').run(bind, fp);
        event(fp, null, 'open', isLikely ? `found by scan ${id}; likely safe: ${reason}` : `found by scan ${id}`, 'scanner', null, at);
        continue;
      }
      db.prepare('UPDATE scan_findings SET severity = ?, line = ?, message = ?, snippet = ?, last_seen = ?, last_run_id = ?, present = 1, tier = ?, tier_reason = ?, original_severity = ?, sink_key = ?, sink_site = ?, sink_shape = ? WHERE fingerprint = ?')
        .run(f.severity || 'medium', f.line, String(f.message || '').slice(0, 500), snippet, at, id, tier, reason, orig, f.sinkKey ?? null, f.sinkSite ?? null, f.sinkShape ?? null, fp);
      db.prepare('UPDATE scan_findings SET bind_hash = ? WHERE fingerprint = ?').run(bind, fp);
      // round 26 (ruling 2): a person's decision on a route finding is for that route's code: a different handler or
      // middleware chain reopens it
      if (BURY.has(old.status) && old.status_bind && bind && old.status_bind !== bind) {
        db.prepare("UPDATE scan_findings SET status = 'open', status_note = ?, status_by = 'scanner', status_via = NULL, status_at = ?, review_state = NULL, confirmed_by = NULL, confirmed_via = NULL, confirmed_at = NULL, confirm_note = NULL, status_bind = NULL WHERE fingerprint = ?").run(`${ROUTE_CHANGED} (scan ${id})`, at, fp);
        event(fp, old.status, 'open', `${ROUTE_CHANGED}: scan ${id} saw a different resolved handler or middleware chain on this route, so the earlier decision no longer counts`, 'scanner', null, at);
        continue;
      }
      if (old.status === 'fixed') {
        db.prepare("UPDATE scan_findings SET status = 'open', status_note = ?, status_by = 'scanner', status_via = NULL, status_at = ?, review_state = NULL WHERE fingerprint = ?").run(`still present in scan ${id}`, at, fp);
        event(fp, 'fixed', 'open', `marked fixed, but scan ${id} still finds it`, 'scanner', null, at);
      } // a person's other decisions (accepted risk, false positive, open) stand
    }
    // only files this scan actually analysed can say a finding is gone (an exclude or a timeout is not "fixed")
    const scanned = Array.isArray(result.scannedFiles) ? new Set(result.scannedFiles) : null;
    const rows = db.prepare('SELECT fingerprint, file, rule_id, line, status, review_state, tier, sink_key, sink_site, sink_shape FROM scan_findings WHERE root = ? AND present IN (1, 2)').all(rootN);
    const mark = db.prepare('UPDATE scan_findings SET present = 0 WHERE fingerprint = ?');
    // round 19 (F1): a main-list finding that is gone only because the same rule now sees the line as sanitized (likely
    // safe, within 3 lines) did not vanish through a code fix the scanner can prove: it stays counted, "not present:
    // pending second review" (present = 2), until two different named admins close it
    // review r19: matched by the sink's identity (rule + file + sink call + request source), however far it moved;
    // findings stored without a sink key (older scans, config/IaC rules) fall back to a 3-line window
    const twinOf = (r) => r.tier !== LIKELY_SAFE && items.find(f => f.tier === LIKELY_SAFE && f.ruleId === r.rule_id && f.file === r.file
      && (r.sink_key && f.sinkKey ? f.sinkKey === r.sink_key : Math.abs((f.line || 0) - r.line) <= 3))
      // review r19 (2): or the same sink (rule, enclosing function, callee, occurrence) is still in the analysed file and
      // only the source spelling or a wrapper changed: nothing the scanner can show as a fix
      || (r.tier !== LIKELY_SAFE && r.sink_shape && sinkSites.has(`${r.file}|${r.sink_shape}`) && !mainSites.has(`${r.file}|${r.sink_shape}`) && { line: r.line, likelySafeBecause: `the same sink call (${r.sink_shape.split('|')[2]}, same literal text) is still in the file, perhaps in a renamed function; only its input changed` })
      || (r.tier !== LIKELY_SAFE && r.sink_site && sinkSites.has(`${r.file}|${r.sink_site}`) && !mainSites.has(`${r.file}|${r.sink_site}`) && { line: r.line, likelySafeBecause: `the same sink (${r.sink_site.split('|').slice(1).join(' ')}) is still in the file; only its input changed` });
    const sinkSites = new Set(Array.isArray(result.sinkSites) ? result.sinkSites : []);
    // a main-list finding at the same sink in this scan supersedes the old one (its text changed): that one counts instead
    const mainSites = new Set(items.filter(f => f.tier !== LIKELY_SAFE).flatMap(f => [f.sinkSite, f.sinkShape].filter(Boolean).map(k => `${f.file}|${k}`)));



    const pend = db.prepare('UPDATE scan_findings SET present = 2 WHERE fingerprint = ?');
    // a "fixed" claim waiting for evidence is settled by this rescan: it covered the file and no longer sees the finding
    const verify = db.prepare("UPDATE scan_findings SET review_state = 'rescan-verified' WHERE fingerprint = ? AND status = 'fixed' AND review_state = 'pending'");
    for (const r of rows) if (!seen.has(r.fingerprint) && (!scanned || scanned.has(r.file))) {
      const twin = (r.status === 'open' || r.review_state === 'pending') && twinOf(r);
      if (twin) {
        pend.run(r.fingerprint);
        event(r.fingerprint, r.status, r.status, `not present in scan ${id}, but only because line ${twin.line} is now ranked likely safe (${String(twin.likelySafeBecause || '').slice(0, 160)}): it stays counted until two different named admins close it`, 'scanner', null, at);
        continue;
      }
      mark.run(r.fingerprint);
      if (verify.run(r.fingerprint).changes) event(r.fingerprint, 'fixed', 'fixed', `scan ${id} covered ${r.file} and no longer finds it: the fix is confirmed by evidence`, 'scanner', null, at);
    }
    // round 21 (ruling 1): a scan of different code resets the inventory confirmation (a scan without a code hash, from
    // an older scanner, cannot show the code is the same, so it resets it too)
    // round 22 (ruling 2): so does a scan with another inventory or other scan options (an exclude list, budgets)
    if (result.coverage) resetStaleApprovals(rootN, result.coverage, id, at);
    const hash = result.coverage?.codeHash || null;
    const invHash = result.coverage?.inventoryHash || null, optHash = result.coverage?.optionsHash || null;
    for (const c of db.prepare('SELECT id, code_hash, inventory_hash, options_hash FROM scan_inventory_confirmations WHERE root = ? AND reset_at IS NULL').all(rootN)) {
      let why = null;
      if (!hash) why = `scan ${id} recorded no code hash, so it cannot show the code is unchanged`;
      else if (c.code_hash !== hash) why = `scan ${id} saw different code (hash ${hash.slice(0, 12)} instead of ${c.code_hash.slice(0, 12)})`;
      else if (!invHash || c.inventory_hash !== invHash) why = `scan ${id} found a different inventory of entry points (inventory hash ${String(invHash || 'none').slice(0, 12)} instead of ${String(c.inventory_hash || 'none').slice(0, 12)})`;
      else if (!optHash || c.options_hash !== optHash) why = `scan ${id} ran with different scan options (${describeOptions(result.coverage?.options)}), so it is not the scan that was confirmed`;
      if (!why) continue;
      db.prepare('UPDATE scan_inventory_confirmations SET reset_at = ?, reset_scan = ?, reset_why = ? WHERE id = ?').run(at, id, why, c.id);
    }
  });
  tx();
  return { id, root: rootN, findings: stored, likelySafe: likely, ms: result.stats?.ms ?? null, at };
}

export function listScanFindings({ root = null, status = null, severity = null, present = null, limit = 2000 } = {}) {
  const where = [], args = [];
  if (root) { where.push('root = ?'); args.push(normRoot(root)); }
  if (status && STATUS_IDS.includes(status)) { where.push('status = ?'); args.push(status); }
  if (severity && SEV_RANK[severity] !== undefined) { where.push('severity = ?'); args.push(severity); }
  if (present === true || present === false) { where.push('present = ?'); args.push(present ? 1 : 0); }
  const rows = db.prepare(`SELECT * FROM scan_findings ${where.length ? 'WHERE ' + where.join(' AND ') : ''} LIMIT ?`).all(...args, Math.min(5000, Number(limit) || 2000));
  const ls = f => Number(f.tier === LIKELY_SAFE);
  return rows.map(view).sort((a, b) => (b.present - a.present) || ls(a) - ls(b) || (SEV_RANK[a.severity] - SEV_RANK[b.severity]) || a.file.localeCompare(b.file) || a.line - b.line);
}

export function getScanFinding(fp) {
  const f = view(db.prepare('SELECT * FROM scan_findings WHERE fingerprint = ?').get(String(fp)));
  if (!f) return null;
  f.events = db.prepare('SELECT from_status, to_status, note, by, via, at FROM scan_finding_events WHERE fingerprint = ? ORDER BY id ASC').all(f.fingerprint)
    .map(e => ({ from: e.from_status, to: e.to_status, note: e.note, by: e.by, via: e.via, at: e.at }));
  return f;
}

/**
 * Change a finding's status. `by` is who did it (token user or local-operator), `via` how they proved it.
 * Round 18: accepting the risk of, or calling false, a critical or high finding takes two different admins. The first
 * request is recorded (status, reason, who) but the finding stays in the headline count, labelled "pending second
 * review". The same status from a DIFFERENT admin confirms it; the same admin again is refused. The shared local
 * identity (local-operator) is one person, so it cannot confirm its own request. Every step is an event.
 */
export function setFindingStatus(fp, { status, note = null } = {}, { by, via = null, at = now(), mintChain = [], google = null, googleNonce = null, carrier = null } = {}) {
  const s = String(status || '');
  if (!STATUS_IDS.includes(s)) throw err(`status must be one of ${STATUS_IDS.join(', ')}`);
  if (note != null && String(note).length > MAX_NOTE) throw err(`the reason is too long (at most ${MAX_NOTE} characters)`);
  const cur = db.prepare('SELECT status, severity, original_severity, review_state, status_by, present, bind_hash, status_minted, status_google, confirmed_by, confirmed_minted, confirmed_google FROM scan_findings WHERE fingerprint = ?').get(String(fp));
  if (!cur) throw err('no such finding', 404);
  const n = note == null ? '' : String(note).trim();
  // round 19: "not present only because a sanitizer was added" needs the two-admin path at any severity
  const serious = SERIOUS.has(cur.severity) || SERIOUS.has(cur.original_severity) || cur.present === 2;
  // review r18: "fixed" on a critical/high also takes it out of the count, so it needs a reason and evidence too
  const reasonNeeded = NEEDS_REASON.has(s) || (s === 'fixed' && serious);
  const rp = reasonNeeded ? reasonProblem(n) : null;
  if (rp) throw err(`"${FINDING_STATUSES.find(x => x.id === s).label}" ${rp}`);
  if (!by) throw err('who made the change is required', 500);
  const who = String(by).normalize('NFKC').trim().slice(0, 120);
  const needsSecond = (BURY.has(s) || s === 'fixed') && serious;
  db.transaction(() => {
    // round 28 (ruling 1): a Google sign-off spends the nonce the panel was issued for exactly this sign-off
    // round 29 (ruling 1): and needs a bound person who is not its carrier nor in the carrier's lineage
    if (google) google = googleIdentity(google, { carrier, introducer: consumeSignoffNonce(googleNonce, statusBinding(fp, s), at) });
    if (needsSecond && cur.status === s && (cur.review_state === 'pending' || cur.review_state === 'one-lineage')) {
      const label = FINDING_STATUSES.find(x => x.id === s).label;
      const sev = cur.original_severity || cur.severity;
      if (!isNamedPrincipal(who)) throw err(`a ${sev} finding needs a second, NAMED admin to confirm "${label}": "${who}" is the shared local identity (the page, the operator secret and default tokens are all one principal). It stays pending and counted until a different named admin confirms.`, 409);
      const first = { by: cur.status_by, chain: chainOf(cur.status_minted), google: jsonOf(cur.status_google) };
      const second = cur.review_state === 'one-lineage' ? { by: cur.confirmed_by, chain: chainOf(cur.confirmed_minted), google: jsonOf(cur.confirmed_google) } : null;
      const me = { by: who, chain: mintChain, google };
      // round 29 (ruling 1): a Google account bound to a person who signed already (or is in that signer's lineage), or
      // a local signer who is the person bound to a Google account that signed already, is the same person
      const gWhy = google ? googleSignOffConflict(me, [first, second].filter(Boolean)) : localAfterGoogleConflict(who, mintChain, [first, second].filter(Boolean));
      if (gWhy) throw err(`a ${sev} finding needs a second, independent person to confirm "${label}": ${gWhy}`, 409);
      for (const other of [first, second].filter(Boolean)) {
        if (other.google?.sub && google?.sub && String(other.google.sub) === String(google.sub)) throw err(`a ${sev} finding needs a second, independent person to confirm "${label}": this Google account (${google.email || google.sub}) already signed it`, 409);
        if (canonicalPrincipal(who) === canonicalPrincipal(other.by)) throw err(`a ${sev} finding needs a second, different named admin to confirm "${label}"; ${who} signed it already`, 409);
        // round 27 (ruling 1): and not a person whose token the other minted, nor the reverse
        const why = !other.google && !google ? signOffConflict(other.by, other.chain, who, mintChain) : null;
        if (why) throw err(`a ${sev} finding needs a second, independent named admin to confirm "${label}": ${why}`, 409);
      }
      // round 28 (ruling 1): two people of one administrator lineage are ONE sign-off: recorded, labelled, still counted
      const lin = sameLineage(first, me);
      if (lin && cur.review_state === 'one-lineage') { event(String(fp), cur.status, s, `note added by ${who} (${lin}; it still counts): ${n}`, who, via, at); return; }
      db.prepare('UPDATE scan_findings SET review_state = ?, confirmed_by = ?, confirmed_via = ?, confirmed_at = ?, confirm_note = ?, confirmed_minted = ?, confirmed_google = ?, lineage_why = ? WHERE fingerprint = ?')
        .run(lin ? 'one-lineage' : 'confirmed', who, via, at, n, chainText(mintChain), googleText(google), lin, String(fp));
      event(String(fp), cur.status, s, lin ? `second sign-off by ${who}, but ${lin}: it is one sign-off, so the finding stays in the open count until someone independent confirms: ${n}` : `confirmed by a second, independent reviewer (${who}${google ? `, Google account ${google.email || google.sub}` : ''}): ${n}`, who, via, at);
      return;
    }
    if (needsSecond && cur.status === s && cur.review_state === 'confirmed') { event(String(fp), cur.status, s, `note added: ${n}`, who, via, at); return; }
    const review = needsSecond ? 'pending' : null;
    db.prepare('UPDATE scan_findings SET status = ?, status_note = ?, status_by = ?, status_via = ?, status_at = ?, review_state = ?, confirmed_by = NULL, confirmed_via = NULL, confirmed_at = NULL, confirm_note = NULL, confirmed_minted = NULL, confirmed_google = NULL, lineage_why = NULL, status_bind = ?, status_minted = ?, status_google = ? WHERE fingerprint = ?')
      .run(s, n || null, who, via, at, review, cur.bind_hash ?? null, chainText(mintChain), googleText(google), String(fp));
    event(String(fp), cur.status, s, needsSecond ? `${n} (${PENDING_LABEL}: ${s === 'fixed' ? 'a rescan that covers the file, or ' : ''}a second, independent person must confirm before it leaves the open count)` : (n || null), who, via, at);
  })();
  return { ...getScanFinding(fp), previous: cur.status };
}

// ── round 28 (ruling 1): nonces for Google sign-ins ─────────────────────────────────────────────────────────────────
export const NONCE_TTL_MS = 10 * 60_000;
const sha256 = (x) => createHash('sha256').update(String(x)).digest('hex');
/** What a nonce is for: one status on one finding, or one public-entry declaration of one scanned folder. */
export const statusBinding = (fp, status) => `status|${String(fp)}|${String(status)}`;
export const publicEntryBinding = (root, id) => `public-entry|${normRoot(root)}|${String(id)}`;
/** Issue a single-use nonce for a Google sign-in bound to `binding` (valid 10 minutes). */
export function issueSignoffNonce(binding, { by = null, at = now() } = {}) {
  const nonce = randomBytes(24).toString('base64url');
  db.prepare('DELETE FROM scan_signoff_nonces WHERE expires_at < ?').run(at - 86_400_000);
  db.prepare('INSERT INTO scan_signoff_nonces (nonce_hash, binding, by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(sha256(nonce), String(binding), by == null ? null : String(by).slice(0, 120), at, at + NONCE_TTL_MS);
  return { nonce, expiresAt: new Date(at + NONCE_TTL_MS).toISOString() };
}
/** Spend a nonce for `binding`; 401 when it is unknown, spent, expired or was issued for another sign-off. */
export function consumeSignoffNonce(nonce, binding, at = now()) {
  const row = nonce ? db.prepare('SELECT binding, by, expires_at, used_at FROM scan_signoff_nonces WHERE nonce_hash = ?').get(sha256(nonce)) : null;
  const bad = (why) => err(`Google sign-off refused: ${why}. Sign in with Google again from the panel.`, 401);
  if (!row) throw bad('the sign-in nonce is unknown');
  if (row.used_at) throw bad('the sign-in nonce was already used (a replayed sign-in)');
  if (row.expires_at < at) throw bad('the sign-in nonce has expired');
  if (row.binding !== String(binding)) throw bad('the sign-in nonce was issued for a different sign-off');
  db.prepare('UPDATE scan_signoff_nonces SET used_at = ? WHERE nonce_hash = ? AND used_at IS NULL').run(at, sha256(nonce));
  return row.by ?? null;   // round 29: the admin the nonce was issued to (who introduced this Google sign-off)
}

export function findingsSummary({ root = null } = {}) {
  const list = listScanFindings({ root });
  const byStatus = Object.fromEntries(STATUS_IDS.map(s => [s, 0]));
  // open findings by severity count the primary tier; likely-safe open findings are counted on their own, never dropped
  // round 18: a critical/high someone asked to bury stays counted until a second admin confirms ("pending second review")
  const openBySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  let openLikelySafe = 0, pendingReview = 0;
  for (const f of list) {
    if (byStatus[f.status] !== undefined) byStatus[f.status]++;
    if ((f.reviewState === 'pending' || f.reviewState === 'one-lineage' || (f.gonePending && f.counted)) && f.present) pendingReview++;
    if (f.counted) { if (f.tier === LIKELY_SAFE) openLikelySafe++; else openBySeverity[f.severity]++; }
  }
  const run = db.prepare(`SELECT * FROM scan_runs ${root ? 'WHERE root = ?' : ''} ORDER BY started_at DESC, rowid DESC LIMIT 1`).get(...(root ? [normRoot(root)] : []));
  const lastRun = run ? { id: run.id, root: run.root, at: run.started_at, ms: run.ms, scannerVersion: run.scanner_version, files: run.files, findings: run.findings,
    likelySafe: run.suppressed, likelySafeList: JSON.parse(run.suppressed_list || '[]'), notes: JSON.parse(run.notes || '[]'), by: run.run_by, via: run.run_via,
    skippedCount: run.skipped_count ?? null, skipped: JSON.parse(run.skipped_list || '[]'), skippedByReason: JSON.parse(run.skipped_by_reason || '{}'), coverage: run.coverage ? JSON.parse(run.coverage) : null } : null;
  const roots = db.prepare('SELECT root, MAX(started_at) AS at FROM scan_runs GROUP BY root ORDER BY at DESC LIMIT 20').all().map(r => r.root);
  return { total: list.length, byStatus, openBySeverity, openLikelySafe, pendingReview, lastRun, roots };
}

// ── round 21 (ruling 1): a person confirms the inventory of entry points ─────────────────────────────────────────────
const lastRunRow = (root) => db.prepare('SELECT id, coverage, started_at FROM scan_runs WHERE root = ? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(normRoot(root));
const confView = (c) => (c ? { id: c.id, root: c.root, scanId: c.scan_id, codeHash: c.code_hash, inventoryHash: c.inventory_hash ?? null, optionsHash: c.options_hash ?? null, entryCount: c.entry_count, note: c.note, by: c.by, via: c.via, at: c.at, singleOperator: !!c.single_operator,
  reset: c.reset_at ? { at: c.reset_at, scanId: c.reset_scan, why: c.reset_why } : null } : null);

/** Round 22: the scan options in a sentence, for a reset reason. */
export function describeOptions(o) {
  if (!o || typeof o !== 'object') return 'options not recorded';
  return [o.exclude?.length ? `exclude ${o.exclude.join(', ')}` : 'no exclude list', o.includeTests ? 'tests included' : 'tests not included', `time budget ${o.timeBudgetMs} ms`, `file limit ${o.maxFiles}`].join(', ');
}

/** The newest inventory confirmation of a scanned folder (with `reset` set when a later scan saw different code), or null. */
export function inventoryConfirmation(root) {
  return confView(db.prepare('SELECT * FROM scan_inventory_confirmations WHERE root = ? ORDER BY at DESC, rowid DESC LIMIT 1').get(normRoot(root)));
}

/** The inventory of the last scan of a folder, its code hash and the confirmation on record. */
export function scanInventory(root) {
  const run = lastRunRow(root);
  const cov = run?.coverage ? JSON.parse(run.coverage) : null;
  return { root: normRoot(root), scanId: run?.id ?? null, scannedAt: run?.started_at ?? null, codeHash: cov?.codeHash ?? null, inventoryHash: cov?.inventoryHash ?? null, inventoryHashPrefix: cov?.inventoryHashPrefix ?? null, optionsHash: cov?.optionsHash ?? null,
    options: cov?.options ?? null, partialScan: cov?.partialScan ?? [], publicData: cov?.publicData ?? null, entryCount: cov?.auth?.entryCount ?? null, stateCounts: cov?.auth?.stateCounts ?? null,
    inventory: cov?.auth?.entries ?? null, signals: cov?.surface?.signals ?? [], confirmation: inventoryConfirmation(root), publicEntries: publicEntriesOf(root, cov) };
}

// ── round 25 (ruling 3): entries declared public by design, approved by two different named admins ─────────────────
const lastCoverage = (root) => { const run = lastRunRow(root); return run?.coverage ? JSON.parse(run.coverage) : null; };
/**
 * id -> [names that approved it], one name per canonical principal. Round 26 (ruling 2): only approvals given for the
 * code the last scan saw count (the declaration's `bind`, the hash of its entries' resolved handlers and middleware
 * chains); a rescan of different code moves the others to the reset history (recordScan).
 * Round 28 (ruling 1): with `{ detail: true }`, id -> { by, signers, independent, why, google }: `independent` when some
 * two of the approvers are of different lineages (principal.js sameLineage), else `why` says they are one lineage.
 */
export function publicEntryApprovals(root, cov = undefined, { detail = false } = {}) {
  const c = cov === undefined ? lastCoverage(root) : cov;
  const binds = new Map((c?.publicEntries || []).map(d => [d.id, d.bind ?? null]));
  const rows = new Map();
  for (const r of db.prepare('SELECT entry_id, by, bind, minted_chain, google FROM scan_public_entry_approvals WHERE root = ? ORDER BY at, rowid').all(normRoot(root))) {
    if (!binds.has(r.entry_id) || (r.bind ?? null) !== binds.get(r.entry_id)) continue;
    if (!rows.has(r.entry_id)) rows.set(r.entry_id, []);
    rows.get(r.entry_id).push({ by: r.by, chain: chainOf(r.minted_chain), google: jsonOf(r.google) });
  }
  const out = new Map();
  for (const [id, list] of rows) {
    if (!detail) { out.set(id, list.map(x => x.by)); continue; }
    let independent = false, why = null;
    for (let i = 0; i < list.length && !independent; i++) for (let j = i + 1; j < list.length && !independent; j++) { const w = sameLineage(list[i], list[j]); if (!w) independent = true; else why = why || w; }
    out.set(id, { by: list.map(x => x.by), signers: list, independent, why: independent ? null : why, google: list.filter(x => x.google?.sub).map(x => ({ sub: x.google.sub, email: x.google.email ?? null })) });
  }
  return out;
}
/** Round 26 (ruling 2): the newest reset of an entry's approvals: { by, at, why } or null. */
function lastReset(root, id) {
  const r = db.prepare('SELECT by, reset_at, reset_why FROM scan_public_entry_approval_resets WHERE root = ? AND entry_id = ? ORDER BY reset_at DESC, rowid DESC LIMIT 1').get(normRoot(root), id);
  return r ? { by: r.by, at: r.reset_at, why: r.reset_why } : null;
}
/** The declarations of the last scan with who approved each and whether it counts (two different named admins). */
export function publicEntriesOf(root, cov = null) {
  const c = cov || lastCoverage(root);
  const ap = publicEntryApprovals(root, c, { detail: true });
  return (c?.publicEntries || []).map(d => {
    const a = ap.get(d.id);
    const by = a?.by || [];
    // round 28 (ruling 1): it counts only when two of its approvers are independent (different lineages)
    const approved = by.length >= 2 && !!a.independent;
    const oneLineage = by.length >= 2 && !a.independent;
    const reset = by.length >= 2 ? null : lastReset(root, d.id);
    return { ...d, approvedBy: by, approved, oneLineage, ...(oneLineage ? { lineageLabel: ONE_LINEAGE, lineageWhy: a.why } : {}), google: a?.google || [], ...(reset ? { reset, resetWhy: reset.why } : {}) };
  });
}
/**
 * Round 26 (ruling 2): after a scan, approvals given for other code than this scan saw (a different resolved handler or
 * middleware chain, or the declaration no longer covers an entry) are reset: moved to the history with the reason.
 */
function resetStaleApprovals(rootN, cov, scanId, at) {
  const binds = new Map((cov?.publicEntries || []).map(d => [d.id, d.bind ?? null]));
  for (const r of db.prepare('SELECT rowid AS rid, * FROM scan_public_entry_approvals WHERE root = ?').all(rootN)) {
    const now0 = binds.has(r.entry_id) ? binds.get(r.entry_id) : undefined;
    if (now0 !== undefined && now0 !== null && (r.bind ?? null) === now0) continue;
    if (now0 === undefined && !binds.size && !cov) continue;
    const why = now0 === undefined ? `${ROUTE_CHANGED}: scan ${scanId} no longer has this declaration`
      : now0 === null ? `${ROUTE_CHANGED}: in scan ${scanId} the declaration covers no entry point`
      : `${ROUTE_CHANGED}: scan ${scanId} saw a different resolved handler or middleware chain (code ${String(now0).slice(0, 12)} instead of ${String(r.bind || 'not recorded').slice(0, 12)}), so ${r.by}'s approval no longer counts`;
    db.prepare('INSERT INTO scan_public_entry_approval_resets (root, entry_id, by, by_canon, via, note, at, bind, reset_at, reset_scan, reset_why) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(rootN, r.entry_id, r.by, r.by_canon, r.via, r.note, r.at, r.bind ?? null, at, scanId, why);
    db.prepare('DELETE FROM scan_public_entry_approvals WHERE rowid = ?').run(r.rid);
  }
}
/**
 * An admin approves an entry the scan root declares public by design (.chandra-security.json publicEntries). It counts
 * only when two different NAMED admins approved the same declaration (the two-admin rule of a buried critical): the
 * shared local identity is refused (403), the same person again, by any spelling (the same confusable skeleton), is
 * refused (409), and a reason of at least 20 real characters is required (400). The declaration must be in the last
 * scan (404 otherwise). Round 26 (ruling 2): the approval is for the code the last scan saw (its `bind`).
 */
export function approvePublicEntry(root, { id, note } = {}, { by, via = null, at = now(), mintChain = [], google = null, googleNonce = null, carrier = null } = {}) {
  const rp = reasonProblem(note);
  if (rp) throw err(`approving a public entry ${rp}`);
  if (String(note).length > MAX_NOTE) throw err(`the reason is too long (at most ${MAX_NOTE} characters)`);
  if (!by) throw err('who approved is required', 500);
  if (!isNamedPrincipal(by)) throw err(`approving a public entry needs a NAMED admin: "${String(by).slice(0, 60)}" is the shared local identity (the page, the operator secret and default tokens are all one principal)`, 403);
  const decl = publicEntriesOf(root).find(d => d.id === String(id || ''));
  if (!decl) throw err('the last scan of this folder has no such public-entry declaration: rescan after editing .chandra-security.json', 404);
  if (!decl.bind) throw err(`${decl.method} ${decl.path} is declared public, but the last scan found no entry point it covers: there is nothing to approve`, 409);
  const canon = canonicalPrincipal(by);
  const priors = db.prepare('SELECT by, minted_chain, google FROM scan_public_entry_approvals WHERE root = ? AND entry_id = ?').all(normRoot(root), decl.id);
  // round 28 (ruling 1): one Google account approves once
  for (const r of priors) { const g = jsonOf(r.google); if (google?.sub && g?.sub && String(g.sub) === String(google.sub)) throw err(`this Google account (${google.email || google.sub}) already approved ${decl.method} ${decl.path}: a second, independent person must approve it`, 409); }
  const prior = priors.find(r => canonicalPrincipal(r.by) === canon);
  if (prior) throw err(`${String(by).slice(0, 60)} (the same person as ${prior.by}) already approved ${decl.method} ${decl.path}: a second, different named admin must approve it`, 409);
  // round 27 (ruling 1): nor someone whose token the first approver minted, or who minted the first approver's
  for (const r of priors) {
    const why = !google && !jsonOf(r.google) ? signOffConflict(r.by, chainOf(r.minted_chain), by, mintChain) : null;
    if (why) throw err(`${decl.method} ${decl.path} needs a second, independent named admin: ${why}`, 409);
  }
  const who = String(by).normalize('NFKC').trim().slice(0, 120);
  db.transaction(() => {
    // round 29 (ruling 1): a Google approval needs a bound person who is not its carrier, nor in the carrier's lineage,
    // nor a person (or in the lineage of a person) who approved already; a local approver is not the person bound to a
    // Google account that approved already
    const others = priors.map(r => ({ by: r.by, chain: chainOf(r.minted_chain), google: jsonOf(r.google) }));
    if (google) google = googleIdentity(google, { carrier, introducer: consumeSignoffNonce(googleNonce, publicEntryBinding(root, decl.id), at) });
    const gWhy = google ? googleSignOffConflict({ by: who, google }, others) : localAfterGoogleConflict(who, mintChain, others);
    if (gWhy) throw err(`${decl.method} ${decl.path} needs a second, independent person: ${gWhy}`, 409);
    db.prepare('INSERT INTO scan_public_entry_approvals (root, entry_id, by, by_canon, via, note, at, bind, minted_chain, google) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(normRoot(root), decl.id, who, canon, via == null ? null : String(via).slice(0, 60), String(note).trim(), at, decl.bind, chainText(mintChain), googleText(google));
  })();
  return publicEntriesOf(root).find(d => d.id === decl.id);
}

/** Round 23 (ruling 3): at most this many entries a page; every entry is served across the pages. */
export const INVENTORY_MAX_PAGE = 500;
/**
 * Round 24 (ruling 2): the form of the hash a client computes over the entries it received (scan.js inventoryHashOf
 * with this prefix; client/src/panels/securityFindings.js RECEIVED_HASH_PREFIX). The scan's own inventory hash is never
 * served, so it cannot be echoed back.
 */
export const RECEIVED_HASH_PREFIX = 'chandra-inventory-received/1';
export const receivedHashOf = (entries) => inventoryHashOf(entries || [], RECEIVED_HASH_PREFIX);
/** Round 24 (ruling 2): what a client may see of the scan's coverage: everything but the inventory hash and its form. */
export function servedCoverage(cov) {
  if (!cov || typeof cov !== 'object') return cov ?? null;
  const { inventoryHash: _h, inventoryHashPrefix: _p, ...rest } = cov;
  return rest;
}
const servedConfirmation = (c) => { if (!c) return c; const { inventoryHash: _h, ...rest } = c; return rest; };
const recordFetch = db.prepare('INSERT OR IGNORE INTO scan_inventory_fetches (root, scan_id, principal, start_idx, end_idx, at) VALUES (?, ?, ?, ?, ?, ?)');
/** Round 24 (ruling 2): how many distinct entries of scan `scanId` the principal was served. */
export function entriesFetched(root, scanId, by) {
  if (!scanId || !by) return 0;
  const rows = db.prepare('SELECT start_idx AS s, end_idx AS e FROM scan_inventory_fetches WHERE root = ? AND scan_id = ? AND principal = ? ORDER BY start_idx, end_idx').all(normRoot(root), String(scanId), fetchPrincipal(by));
  let covered = 0, reach = 0;
  for (const r of rows) { if (r.e <= reach) continue; covered += r.e - Math.max(r.s, reach); reach = r.e; }
  return covered;
}
/**
 * Round 23 (ruling 3): one page of the last scan's inventory, with the total and the page count. Round 24 (ruling 2):
 * the page served is recorded for the principal who fetched it (`by`, canonical), and the inventory hash and its
 * canonical prefix are not served; `fetchedByYou` says how many entries of this scan that principal has been served.
 */
export function inventoryPage(root, { page = 1, pageSize = INVENTORY_MAX_PAGE } = {}, { by = null, at = now() } = {}) {
  const { inventoryHash: _h, inventoryHashPrefix: _p, ...all } = scanInventory(root);
  const size = Math.max(1, Math.min(INVENTORY_MAX_PAGE, Math.floor(Number(pageSize)) || INVENTORY_MAX_PAGE));
  const list = Array.isArray(all.inventory) ? all.inventory : null;
  const total = list ? list.length : 0;
  const pages = Math.max(1, Math.ceil(total / size));
  const p = Math.max(1, Math.floor(Number(page)) || 1);
  const start = Math.min(total, (p - 1) * size), end = Math.min(total, p * size);
  if (by && all.scanId && end > start) recordFetch.run(all.root, all.scanId, fetchPrincipal(by), start, end, at);
  return { ...all, confirmation: servedConfirmation(all.confirmation), inventory: list ? list.slice(start, end) : null, page: p, pageSize: size, pages, total,
    ...(by ? { fetchedByYou: entriesFetched(root, all.scanId, by) } : {}) };
}

/** Round 21b (ruling 2): the install declares one operator, so the shared local identity may confirm (and says so). */
export const singleOperatorInstall = (env = process.env) => String(env.CHANDRA_SINGLE_OPERATOR || '').trim() === '1';
export const INVENTORY_CHANGED = 'the inventory changed since you viewed it';

/**
 * An admin states that the last scan's inventory of entry points is complete. It is tied to that scan's code hash: a
 * later scan of different code resets it. Needs a reason (what was checked); an empty inventory, or a scan from before
 * code hashes were recorded, cannot be confirmed. Over HTTP this is an admin write, so it leaves a signed admin_audit
 * receipt that carries the code hash and names who confirmed.
 */
export function confirmInventory(root, { note = null, scanId = null, codeHash = null, inventoryHash = null, optionsHash = null } = {}, { by, via = null, at = now() } = {}) {
  const rp = reasonProblem(note);
  if (rp) throw err(`confirming the inventory ${rp}`);
  if (String(note).length > MAX_NOTE) throw err(`the reason is too long (at most ${MAX_NOTE} characters)`);
  if (!by) throw err('who confirmed is required', 500);
  // round 21b (ruling 2): only a named principal confirms; the shared local identity (the page, the operator secret,
  // default tokens) is one person nobody can name, unless the install declares a single operator
  const single = !isNamedPrincipal(by);
  if (single && !singleOperatorInstall()) throw err(`confirming the inventory needs a NAMED admin (a token minted for a person): "${String(by).slice(0, 60)}" is the shared local identity (the page, the operator secret and default tokens are all one principal). On an install with one operator, set CHANDRA_SINGLE_OPERATOR=1; the confirmation then says it was given on a single-operator install.`, 403);
  const run = lastRunRow(root);
  if (!run) throw err('this folder has no scan on record: scan it first', 404);
  const cov = run.coverage ? JSON.parse(run.coverage) : null;
  if (!cov?.codeHash || !cov?.auth) throw err('the last scan recorded no code hash or inventory (an older scan): rescan before confirming', 409);
  const entryCount = Number(cov.auth.entryCount ?? (cov.auth.entries || []).length) || 0;
  if (!entryCount) throw err('the last scan found 0 entry points: there is no inventory to confirm. If the application serves requests, the scanner did not recognise how.', 409);
  // round 21b (ruling 2): the confirmation is bound to the scan the person saw: its id and code hash must be the latest
  // round 22 (ruling 2): a scan that looked at less than the whole application cannot be confirmed
  const partial = Array.isArray(cov.partialScan) ? cov.partialScan : [];
  if (partial.length) throw err(`this scan cannot be confirmed: it did not look at the whole application (${partial.map(x => x.why).join('; ')}). Rescan without exclusions and confirm that scan.`, 409);
  if (!cov.inventoryHash || !cov.optionsHash) throw err('the last scan recorded no inventory or options hash (an older scan): rescan before confirming', 409);
  // round 22 (ruling 2): ...and to the scan options it showed
  if (String(scanId ?? '') !== run.id || String(codeHash ?? '') !== cov.codeHash || String(optionsHash ?? '') !== cov.optionsHash) {
    throw err(`${INVENTORY_CHANGED}: ${scanId ? `you viewed scan ${String(scanId).slice(0, 40)}${codeHash ? ` (code hash ${String(codeHash).slice(0, 12)})` : ''}` : 'the request named no scan id and code hash'}${scanId && String(optionsHash ?? '') !== cov.optionsHash ? ' with other (or no) scan options' : ''}, but the latest scan of this folder is ${run.id} (code hash ${cov.codeHash.slice(0, 12)}). Reload the inventory, check it, and confirm again.`, 409);
  }
  // round 24 (ruling 2): proof the person was served every entry. The server recorded which entries of this scan this
  // principal fetched; every one must have been served to THEM (another person's fetches do not count), and the hash
  // they send must be the hash of exactly those entries as received (the scan's own inventory hash is never served).
  const fetched = entriesFetched(root, run.id, by);
  if (fetched < entryCount) {
    throw err(`you have been served ${fetched} of the ${entryCount} entries of scan ${run.id} (fetched ${fetched} of ${entryCount}): open every page of the inventory yourself, check every entry, and confirm again. Pages fetched by someone else do not count.`, 409);
  }
  const expected = receivedHashOf(cov.auth.entries);
  if (String(inventoryHash ?? '') !== expected) {
    throw err(`the hash you sent (${inventoryHash ? String(inventoryHash).slice(0, 12) : 'none'}) is not the hash of the ${entryCount} entries you were served: reload every page of the inventory, check every entry, and confirm again`, 409);
  }
  const id = 'inv-' + randomUUID().slice(0, 12);
  const who = String(by).normalize('NFKC').trim().slice(0, 120);
  db.prepare('INSERT INTO scan_inventory_confirmations (id, root, scan_id, code_hash, inventory_hash, options_hash, entry_count, note, by, via, at, single_operator) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, normRoot(root), run.id, cov.codeHash, cov.inventoryHash, cov.optionsHash, entryCount, String(note).trim(), who, via == null ? null : String(via).slice(0, 60), at, single ? 1 : 0);
  return { ...servedConfirmation(inventoryConfirmation(root)), sharedIdentity: single, ...(single ? { status: 'confirmed on a single-operator install' } : {}) };
}

/** Round 28 (ruling 1): id -> names, only for declarations two independent people approved. */
function independentApprovals(root) {
  const out = new Map();
  for (const [id, a] of publicEntryApprovals(root, undefined, { detail: true })) if (a.independent) out.set(id, a.by);
  return out;
}
/** The scanned app's 164.312 table from the store: findings, the last run's coverage and the inventory confirmation. */
export function hipaaAppFor(root, { now: at = now() } = {}) {
  const last = findingsSummary({ root }).lastRun;
  const scanId = lastRunRow(root)?.id ?? null;
  return { ...hipaaForScan({ root, findings: listScanFindings({ root }), now: at, scanned: !!last, coverage: last?.coverage ?? null, confirmation: inventoryConfirmation(root), scanId, approvedEntries: independentApprovals(root), declarations: publicEntriesOf(root), dynamic: dynamicBrief(root) }), scanId };
}

/** Run scanRepo in a worker thread so a big repo never blocks the server; resolves to the scanRepo result. */
// Round 21b (ruling 4, memory): the worker's heap is capped, so V8 collects garbage before the process grows past it
// (uncapped, the same 5,124-file scan peaked anywhere from 670 MB to 980 MB of RSS with a live set under 320 MB). A
// repository whose live set does not fit is scanned again once with a larger cap, and the result says so in a note.
export const SCAN_HEAP_MB = 384;
export const SCAN_HEAP_RETRY_MB = 2048;
function scanOnce(root, opts, timeoutMs, heapMb) {
  return new Promise((res, rej) => {
    const w = new Worker(new URL('./scan-worker.js', import.meta.url), { workerData: { root, opts }, resourceLimits: { maxOldGenerationSizeMb: heapMb } });
    const t = setTimeout(() => { w.terminate(); rej(err('the scan took too long and was stopped', 504)); }, timeoutMs);
    w.once('message', m => { clearTimeout(t); w.terminate(); m.error ? rej(err(m.error, 400)) : res(m.result); });
    w.once('error', e => { clearTimeout(t); rej(Object.assign(err(e.message, 500), { oom: e.code === 'ERR_WORKER_OUT_OF_MEMORY' })); });
  });
}
export async function scanInWorker(root, opts = {}, { timeoutMs = 180_000, heapMb = SCAN_HEAP_MB } = {}) {
  try { return await scanOnce(root, opts, timeoutMs, heapMb); }
  catch (e) {
    if (!e.oom || heapMb >= SCAN_HEAP_RETRY_MB) throw e;
    const r = await scanOnce(root, opts, timeoutMs, SCAN_HEAP_RETRY_MB);
    r.notes = [`the scan needed more than ${heapMb} MB of heap and was run again with ${SCAN_HEAP_RETRY_MB} MB`, ...(r.notes || [])];
    return r;
  }
}

// ── round 27 (ruling 3): a signed approvals file for CI ─────────────────────────────────────────────────────────────
/**
 * The decisions on record for a scanned folder, as one body signed with Chandra's Ed25519 identity key: public entries
 * approved by two different people (with the route code hash they were given for), and accepted risks and false
 * positives that stand (a critical or high one only once a second person confirmed it), each with its code hash and
 * signer names. The CLI's --approvals applies only entries whose code hash still matches. Signed: who exported it, when.
 */
export function exportApprovals(root, { by = 'local-operator', at = now() } = {}) {
  const run = lastRunRow(root);
  if (!run) throw err('this folder has not been scanned: scan it first', 404);
  const cov = run.coverage ? JSON.parse(run.coverage) : null;
  const entries = [];
  // round 28 (ruling 1): every two-person entry says whether its signers are independent; one of a single administrator
  // lineage is exported (so CI can say why) but marked independent: false, and CI clears nothing on it
  const approvals = publicEntryApprovals(root, cov, { detail: true });
  for (const d of cov?.publicEntries || []) {
    const a = approvals.get(d.id);
    const signers = a?.by || [];
    if (new Set(signers.map(canonicalPrincipal)).size >= 2 && d.bind) entries.push({ kind: 'public-entry', declId: d.id, method: d.method, path: d.path, codeHash: d.bind, signers, independent: !!a.independent, ...(a.independent ? {} : { lineage: a.why || ONE_LINEAGE }), ...(a.google.length ? { google: a.google } : {}) });
  }
  for (const r of db.prepare("SELECT rule_id, file, line, snippet, severity, original_severity, status, status_by, confirmed_by, review_state, bind_hash, present, status_google, confirmed_google, lineage_why FROM scan_findings WHERE root = ? AND status IN ('accepted_risk', 'false_positive')").all(normRoot(root))) {
    if (r.review_state === 'pending') continue;                          // a serious one still waits for its second person
    const needsTwo = SERIOUS.has(r.severity) || SERIOUS.has(r.original_severity) || r.present === 2;
    if (needsTwo && r.review_state !== 'confirmed' && r.review_state !== 'one-lineage') continue;
    const key = findingKey({ ruleId: r.rule_id, file: r.file, snippet: r.snippet });
    const google = [jsonOf(r.status_google), jsonOf(r.confirmed_google)].filter(g => g?.sub).map(g => ({ sub: g.sub, email: g.email ?? null, ...(g.person ? { person: g.person } : {}) }));
    const independent = needsTwo ? r.review_state === 'confirmed' : null;
    entries.push({ kind: r.status === 'accepted_risk' ? 'accepted-risk' : 'false-positive', ruleId: r.rule_id, file: r.file, line: r.line, key, codeHash: r.bind_hash || key, needsTwo, independent, ...(independent === false ? { lineage: r.lineage_why || ONE_LINEAGE } : {}), signers: [r.status_by, ...(r.confirmed_by ? [r.confirmed_by] : [])], ...(google.length ? { google } : {}) });
  }
  const conf = inventoryConfirmation(root);
  if (conf && cov?.codeHash && conf.codeHash === cov.codeHash) entries.push({ kind: 'inventory-confirmation', codeHash: conf.codeHash, signers: [conf.by] });
  // round 28 (ruling 3): the repository the decisions were made for; the CLI refuses the file for any other
  const body = { spec: APPROVALS_SPEC, root: normRoot(root), repo: cov?.repo ?? null, scanId: run.id, exportedBy: String(by).slice(0, 120), exportedAt: new Date(at).toISOString(), entries };
  const kp = signingKey();
  const signature = cryptoSign(null, Buffer.from(canonicalJson(body)), kp.privateKey).toString('hex');
  // round 29 (ruling 3): decisions made after this are not in CI until the next export, and the dashboard says so
  db.prepare('INSERT INTO scan_approval_exports (root, at, scan_id, by) VALUES (?, ?, ?, ?)').run(normRoot(root), at, run.id, String(by).slice(0, 120));
  exportedAt.set(normRoot(root), Math.max(at, exportedAt.get(normRoot(root)) ?? 0));
  return { body, signature, publicKeyHex: kp.publicKeyHex, alg: 'Ed25519', verify: `node scripts/security-scan.mjs <folder> --approvals <this file> --approvals-key ${kp.publicKeyHex}` };
}
