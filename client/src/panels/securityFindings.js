/**
 * Screen logic of the security findings dashboard (gauntlet r11 D6): severity and status words a non-engineer can
 * read, who changed a finding in plain words, when a status change can be saved, filtering and the card summary.
 * Pure: no fetch, no React, so it is unit-tested (test/security-findings-model.test.js).
 */

const SEVERITY = {
  critical: { label: 'Critical', color: '#dc2626', hint: 'Fix now: an attacker could take over or read everything.' },
  high: { label: 'High', color: '#ea580c', hint: 'Fix soon: real damage is likely if someone finds it.' },
  medium: { label: 'Medium', color: '#ca8a04', hint: 'Plan a fix: harmful in some situations.' },
  low: { label: 'Low', color: '#64748b', hint: 'Worth tidying up: limited harm on its own.' },
};
export const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low'];
export const severityMeta = (s) => SEVERITY[s] || { label: 'Unknown', color: '#6b7280', hint: '' };

const STATUS = {
  open: { label: 'Open', color: '#f59e0b', help: 'Not looked at yet, or still needs fixing.' },
  accepted_risk: { label: 'Accepted risk', color: '#a855f7', help: 'It is real, but we decided to live with it. Say why.' },
  fixed: { label: 'Fixed', color: '#22c55e', help: 'The code was changed. If the next scan still finds it, it reopens by itself.' },
  false_positive: { label: 'False positive', color: '#64748b', help: 'Not actually a problem here. Say why, so the next person understands.' },
};
export const STATUS_ORDER = ['open', 'accepted_risk', 'fixed', 'false_positive'];

/** Second review ruling: a filter never hides a finding. One it judges safe is listed last, with this badge and its reason. */
export const LIKELY_SAFE_META = { label: 'Likely safe', color: '#0ea5e9', help: 'The scanner\'s precision check thinks this is probably not exploitable and says why. It is still listed so a person decides.' };
export const isLikelySafe = f => f?.tier === 'likely-safe';
export const statusMeta = (s) => STATUS[s] || { label: String(s || 'Unknown'), color: '#6b7280', help: '' };

const HIPAA = { met: { label: 'Met', color: '#22c55e' }, partial: { label: 'Partial', color: '#f59e0b' }, gap: { label: 'Gap', color: '#dc2626' }, 'not-assessed': { label: 'Not assessed', color: '#6b7280' }, 'partially-assessed': { label: 'Partially assessed', color: '#a3a3a3' }, 'no-findings': { label: 'No scanner findings', color: '#0ea5e9' }, 'inventory-needs-confirmation': { label: 'Inventory needs confirmation', color: '#f59e0b' }, 'no-gaps-found': { label: 'No gaps found (confirmed inventory)', color: '#0ea5e9' }, 'not-scanned': { label: 'Not scanned', color: '#6b7280' } };

/**
 * Round 21 (ruling 1): the entry-point inventory, grouped by state. A static scanner cannot prove the list is complete,
 * so a person checks it and confirms; any gap, unknown or unmodelled entry keeps the control from reading clean.
 */
export const INVENTORY_STATES = [
  { id: 'gap', label: 'Gap', color: '#dc2626', help: 'Reaches protected data with no gate on its path.' },
  { id: 'authz-unknown', label: 'Authorization unknown', color: '#f97316', help: 'Signed-in callers reach it and it loads or changes a record by an id from the request, but no check ties that record to the caller: no where-term on the caller\'s id or clinic, and no ownership or role check that refuses first.' },
  { id: 'unresolved-gate', label: 'Unresolved gate', color: '#ea580c', help: 'Its only gate is imported from a file that does not exist or a package the scanner cannot read, so it is not counted as gated.' },
  { id: 'unknown', label: 'Unknown', color: '#f59e0b', help: 'The scanner could not tell (a mount it could not resolve, or a handler it could not read).' },
  { id: 'unmodelled', label: 'Unmodelled', color: '#f59e0b', help: 'A way in the scanner recognises but has no model for.' },
  { id: 'gated', label: 'Gated', color: '#22c55e', help: 'An authentication gate is on its path.' },
  { id: 'public', label: 'Public by design', color: '#0ea5e9', help: 'Ungated, and its resolved handler touches no patient data; each has its reason.' },
  { id: 'modelled', label: 'Listener of a modelled app', color: '#a3a3a3', help: 'Where a modelled app listens; its routes are listed separately.' },
];
export const inventoryStateMeta = (s) => INVENTORY_STATES.find(x => x.id === s) || { id: s, label: String(s || 'unknown'), color: '#6b7280', help: '' };
/** Entries by state, in the order above, each { ...meta, entries }; only states that occur. */
export function inventoryGroups(inventory) {
  const by = new Map();
  for (const e of inventory || []) { if (!by.has(e.state)) by.set(e.state, []); by.get(e.state).push(e); }
  const known = INVENTORY_STATES.filter(s => by.has(s.id)).map(s => ({ ...s, entries: by.get(s.id) }));
  const other = [...by.keys()].filter(k => !INVENTORY_STATES.some(s => s.id === k)).map(k => ({ ...inventoryStateMeta(k), entries: by.get(k) }));
  return [...known, ...other];
}
/**
 * Round 26 (ruling 4): one inventory row's name in words: "route GET /x", "listener app on port 3000". A listener whose
 * name or port the scanner could not read says "(unknown)", never "undefined".
 */
export function entryLabel(e) {
  if (!e) return '';
  if (e.kind === 'listener') return `listener ${e.listener || '(unknown)'} on port ${e.port || '(unknown)'}`;
  return [e.kind, e.method, e.path].filter(x => x !== undefined && x !== null && x !== '').join(' ');
}
/**
 * Round 25 (ruling 3): an entry the scan root declares public by design (.chandra-security.json publicEntries), in
 * words: its reason, who approved it, and whether it counts yet (two different named admins).
 */
export function declarationLine(d) {
  if (!d) return '';
  const by = (d.approvedBy || []).join(' and ');
  const reset = !d.approved && d.resetWhy ? ` Earlier approvals were reset: ${d.resetWhy}.` : '';
  // round 28 (ruling 1): two approvers of one administrator lineage are one approval, and the line says so
  if (d.oneLineage) return `${d.method} ${d.path} is declared public by design: "${d.reason}". Approved by ${by}, but that is the ${ONE_LINEAGE_TEXT}${d.lineageWhy ? ` (${String(d.lineageWhy).replace(`${ONE_LINEAGE_TEXT}: `, '')})` : ''}: it does not count until someone independent approves it (sign in with Google to approve).${reset}`;
  return `${d.method} ${d.path} is declared public by design: "${d.reason}". ${d.approved ? `Approved by ${by} (independent sign-offs): it counts as public.` : by ? `Approved by ${by}; a second, independent person must approve it before it counts.` : 'Not approved yet: two independent people must approve it before it counts.'}${reset}`;
}
/** The confirmation line under the inventory: who confirmed and when, or why it no longer counts. */
export function confirmationLine(c, now = Date.now()) {
  if (!c) return 'Nobody has confirmed this inventory yet. Check every entry point against how the application is deployed, then confirm it.';
  const who = whoLabel(c.by, c.via);
  if (c.reset) return `Confirmed by ${who} ${relTime(c.at, now)}, then reset ${relTime(c.reset.at, now)}: ${c.reset.why}. Confirm the new inventory.`;
  if (c.valid === false) return `Confirmed by ${who} ${relTime(c.at, now)} for different code: confirm this scan's inventory.`;
  return `Confirmed complete by ${who} ${relTime(c.at, now)}${c.singleOperator ? ' (confirmed on a single-operator install)' : ''} (${c.entryCount} entry points, code ${String(c.codeHash || '').slice(0, 12)})${c.note ? `: "${c.note}"` : ''}.`;
}
/**
 * Round 21b (ruling 2): the confirm request names the scan and code hash the panel displayed, so a newer scan that
 * landed while the person was reading is refused (409 "the inventory changed since you viewed it") instead of being
 * confirmed unseen. Round 22 (ruling 2): it also names the inventory and options hashes the panel displayed.
 * Round 23 (ruling 3): the inventory hash is the one the panel computed over the entries it received (`view`, from
 * loadInventory), never the server's value echoed back: the server accepts it only when every entry was received.
 */
export function confirmBody(root, note, s, view = null) {
  return { root, note, scanId: s?.scanId ?? null, codeHash: s?.codeHash ?? null, inventoryHash: view?.hash ?? null, optionsHash: s?.optionsHash ?? null };
}

// ── Round 23 (ruling 3): the panel loads every page of the inventory and hashes exactly what it received ───────────
export const INVENTORY_PAGE_SIZE = 500;
/**
 * The inventory hash in the server's canonical form (server/security/scan.js inventoryHashOf): SHA-256 of the UTF-8
 * text `<prefix>\n` plus one row per entry (file, line, kind, state, method, path joined by U+0000), rows sorted by
 * UTF-16 code units, each ended by `\n`. Round 24 (ruling 2): the server no longer serves its own inventory hash or
 * its prefix; the panel hashes what it received in the received-entries form (server/security/findings.js
 * RECEIVED_HASH_PREFIX) and the server checks it against the entries it served to this same person.
 */
export const RECEIVED_HASH_PREFIX = 'chandra-inventory-received/1';
export async function inventoryHashOf(entries, prefix = RECEIVED_HASH_PREFIX) {
  if (!prefix) return null;
  const rows = (entries || []).map(e => [e.file, e.line, e.kind, e.state, e.method || '', e.path || ''].map(x => String(x ?? '')).join('\u0000')).sort();
  const bytes = new TextEncoder().encode(`${prefix}\n` + rows.map(r => r + '\n').join(''));
  const subtle = globalThis.crypto?.subtle;
  const digest = subtle ? new Uint8Array(await subtle.digest('SHA-256', bytes)) : sha256(bytes);
  return [...digest].map(b => b.toString(16).padStart(2, '0')).join('');
}
// SHA-256 for pages served without a secure context (no crypto.subtle), FIPS 180-4
const K256 = new Uint32Array([0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
export function sha256(bytes) {
  const len = bytes.length, total = Math.ceil((len + 9) / 64) * 64;
  const m = new Uint8Array(total); m.set(bytes); m[len] = 0x80;
  const dv = new DataView(m.buffer);
  dv.setUint32(total - 8, Math.floor(len / 0x20000000)); dv.setUint32(total - 4, (len * 8) >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3), s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i]) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  const out = new Uint8Array(32); const ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, h[i]);
  return out;
}
/**
 * Fetch every page (fetchPage(page, pageSize) resolves to the route's JSON) and hash the entries received.
 * { meta (page 1), entries, total, complete, hash, error }. A page from another scan, or a failed fetch, leaves it
 * incomplete; an incomplete view cannot be confirmed.
 */
export async function loadInventory(fetchPage, { pageSize = INVENTORY_PAGE_SIZE, onPage = null } = {}) {
  let meta = null, total = 0, error = null;
  const entries = [];
  try {
    meta = await fetchPage(1, pageSize);
    total = Number(meta?.total) || 0;
    entries.push(...(meta?.inventory || [])); onPage?.(entries.length, total);
    for (let p = 2; p <= (Number(meta?.pages) || 1); p++) {
      const pg = await fetchPage(p, meta.pageSize || pageSize);
      if (pg?.scanId !== meta.scanId || pg?.codeHash !== meta.codeHash) { error = 'a newer scan landed while the inventory was loading: reload it'; break; }
      entries.push(...(pg.inventory || [])); onPage?.(entries.length, total);
    }
  } catch (e) { error = e?.message || String(e); }
  const hash = meta ? await inventoryHashOf(entries) : null;
  const complete = !error && !!meta && Array.isArray(meta.inventory) && entries.length === total;
  return { meta, entries, total, complete, hash, error };
}
/**
 * The confirm button is enabled only when every entry was received. Round 24 (ruling 2): the server, not the panel,
 * checks the hash, against the entries it recorded serving to this person.
 */
export const canConfirm = (view) => !!(view && view.complete && view.hash && view.meta?.scanId && view.entries?.length === view.total);
/** What the panel has loaded: "Loaded N of M entry points" until every entry is in. */
export function inventoryLoadLine(view) {
  if (!view) return 'Loading the inventory…';
  const got = view.entries?.length || 0;
  if (view.complete) return `All ${view.total} entry points loaded and shown below: a confirmation covers exactly these.`;
  return `Loaded ${got} of ${view.total} entry points${view.error ? ` (${view.error})` : ''}. Every entry must load before the inventory can be confirmed.`;
}
/** Round 22 (ruling 3): the public-data allow-list this scan used (checked in as .chandra-security.json; no defaults). */
export function publicDataLine(pd) {
  if (!pd || !pd.found) return 'Public data: none declared. Every table an anonymous read touches is listed as unknown until it is declared public in .chandra-security.json {"publicData": [...]} at the scan root.';
  const list = (pd.tables || []).length ? pd.tables.join(', ') : 'none';
  return `Public data declared in ${pd.file || '.chandra-security.json'}: ${list}. Anonymous reads of these tables are public; any other table is unknown.${pd.error ? ` (${pd.error})` : ''}`;
}
/** Round 22 (ruling 2): why a scan cannot be confirmed (an exclude list, a budget or file limit reached); '' when it can. */
export function partialScanLine(ps) {
  if (!Array.isArray(ps) || !ps.length) return '';
  return `This scan did not look at the whole application (${ps.map(x => x.why).join('; ')}). It cannot be confirmed: rescan without exclusions.`;
}
/** Advisory items are information only: listed, never lowering a status (round 21 ruling 5). */
export const ADVISORY_META = { label: 'Advisory', color: '#64748b', help: 'Hardening advice, shown for information. It does not lower a HIPAA status.' };

/** Round 19: how much of the scanned code was read, per language (files analysed vs not analysed). */
export function coverageLines(coverage) {
  if (!coverage || !coverage.byLanguage) return ['Coverage of this scan was not recorded (an older scan): rescan before relying on "no findings".'];
  const head = coverage.codeTotal ? `${coverage.codeAnalysed} of ${coverage.codeTotal} code files were analysed${coverage.codeAnalysed < coverage.codeTotal ? ': the files not analysed are not covered by the results' : ''}.` : 'No code files were found; only configuration was read.';
  const rows = Object.entries(coverage.byLanguage).sort((a, b) => (b[1].analysed + b[1].skipped) - (a[1].analysed + a[1].skipped))
    .map(([lang, v]) => `${lang}: ${v.analysed} analysed, ${v.skipped} not analysed${v.supported ? '' : ' (language unsupported)'}`);
  return [head, ...rows];
}
export const hipaaStatusMeta = (s) => HIPAA[s] || { label: 'Unknown', color: '#6b7280' };

export const needsReason = (status) => status === 'accepted_risk' || status === 'false_positive';
// round 18: the server refuses shorter reasons (server/security/findings.js MIN_REASON)
export const MIN_REASON = 20;

/** Round 18: a critical/high someone asked to bury stays counted until a different admin confirms. '' when not pending. */
export function reviewLabel(f) {
  if (!f) return '';
  // round 29 (ruling 3): a decision CI will not apply says so, in the words the CLI uses
  const ci = f.ciApplies === false && f.ciNote ? String(f.ciNote) : '';
  if (!f.reviewState) return ci ? `${ci.charAt(0).toUpperCase()}${ci.slice(1)}.` : '';
  if (f.reviewState === 'confirmed' && ci) return `Signed by ${whoLabel(f.statusBy, f.statusVia)} and ${whoLabel(f.confirmedBy, f.confirmedVia)}: ${ci}.`;
  if (f.reviewState === 'pending') return `Pending second review: ${f.statusBy ? whoLabel(f.statusBy, f.statusVia) : 'one admin'} asked for "${statusMeta(f.status).label}". It stays in the open count until a different admin confirms.`;
  if (f.reviewState === 'confirmed') return `Confirmed by ${whoLabel(f.confirmedBy, f.confirmedVia)} after ${whoLabel(f.statusBy, f.statusVia)} asked (independent sign-offs).`;
  // round 28 (ruling 1)
  if (f.reviewState === 'one-lineage') return `${whoLabel(f.statusBy, f.statusVia)} and ${whoLabel(f.confirmedBy, f.confirmedVia)} signed "${statusMeta(f.status).label}", but that is the ${ONE_LINEAGE_TEXT}. It stays in the open count until someone independent (signed in with Google) confirms.`;
  return '';
}

/** Round 18: every file the last scan did not analyse, with its reason (nothing disappears silently). */
export function skippedLines(lastRun, { limit = 500 } = {}) {
  const list = lastRun?.skipped || [];
  const out = list.slice(0, limit).map(s => `${s.file} — ${s.reason}`);
  const total = lastRun?.skippedCount ?? list.length;
  if (total > out.length) out.push(`… and ${total - out.length} more not listed here`);
  return out;
}

/** Can this change be saved? { ok, why } — why is shown next to the disabled button. */
/** Same rule as the server (server/security/findings.js reasonProblem): real characters, no padding. */
export function reasonOk(note) {
  const t = String(note ?? '').normalize('NFKC');
  return t.replace(/\s+/g, '').replace(/(.)\1{2,}/gu, '$1').length >= MIN_REASON && new Set(t.replace(/\s+/g, '').toLowerCase()).size >= 8;
}

export function saveCheck({ current, next, note, severity = null }) {
  if (!next) return { ok: false, why: 'Pick what this finding is.' };
  if (next === current && !String(note || '').trim()) return { ok: false, why: 'Nothing changed yet.' };
  if ((needsReason(next) || (next === 'fixed' && (severity === 'critical' || severity === 'high'))) && !reasonOk(note)) return { ok: false, why: `Write a short reason (why it is ${statusMeta(next).label.toLowerCase()}), so the next person understands.` };
  return { ok: true, why: '' };
}

const rank = (s) => { const i = SEVERITY_ORDER.indexOf(s); return i < 0 ? 9 : i; };
/** Filter ({ status: id|'all', severity: id|'all', query }) and sort: present first, then severity, file, line. */
export function filterFindings(list, { status = 'open', severity = 'all', query = '', tier = 'all' } = {}) {
  const q = String(query || '').trim().toLowerCase();
  return (list || [])
    .filter(f => status === 'all' || f.status === status)
    .filter(f => severity === 'all' || !severity || f.severity === severity)
    .filter(f => tier === 'all' || (tier === 'likely-safe') === isLikelySafe(f))
    .filter(f => !q || [f.file, f.ruleId, f.ruleName, f.message, f.plain?.what, f.snippet].some(x => String(x || '').toLowerCase().includes(q)))
    .sort((a, b) => (Number(b.present !== false) - Number(a.present !== false)) || (Number(isLikelySafe(a)) - Number(isLikelySafe(b))) || rank(a.severity) - rank(b.severity) || String(a.file).localeCompare(String(b.file)) || (a.line || 0) - (b.line || 0));
}

/** Who made a change, from the stored principal and how it was proved (server/mcp/auth.js adminActor). */
export function whoLabel(by, via) {
  if (!by) return 'unknown';
  if (by === 'scanner') return 'the scanner';
  if (by === 'local-operator') {
    if (via === 'browser-page') return 'the owner, on Chandra\'s paired page';
    if (via === 'browser-page-unpaired') return 'someone on this computer, on Chandra\'s page (pairing off)';
    if (via === 'operator-secret') return 'the owner, with the local operator secret';
    return 'a local process on this computer';
  }
  return via ? `${by} (token "${via}")` : by;
}

export function relTime(ts, now = Date.now()) {
  if (!ts) return 'never';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

/** The Command Center card's line. */
export function cardSummary(summary) {
  if (!summary || !summary.lastRun) return 'Not scanned yet';
  const open = summary.byStatus?.open || 0;
  // round 19 (F2): a clean card says how much code it covers: "No open findings" over 0 of 3 files is not a clean bill
  const cov = summary.lastRun.coverage;
  const partial = cov && cov.codeTotal > 0 && cov.codeAnalysed < cov.codeTotal;
  if (!open && !summary.pendingReview) return partial ? `No open findings in the ${cov.codeAnalysed} of ${cov.codeTotal} code files this scanner read` : 'No open findings';
  const parts = SEVERITY_ORDER.filter(s => summary.openBySeverity?.[s]).map(s => `${summary.openBySeverity[s]} ${s}`);
  const likely = summary.openLikelySafe ? ` (+${summary.openLikelySafe} likely safe)` : '';
  const pending = summary.pendingReview ? ` · ${summary.pendingReview} pending second review` : '';
  return `${open} open${parts.length ? ' · ' + parts.join(', ') : ''}${likely}${pending}${partial ? ` · ${cov.codeAnalysed} of ${cov.codeTotal} code files read` : ''}`;
}

// ── round 28 (ruling 1): independent sign-offs through Google ───────────────────────────────────────────────────────
export const ONE_LINEAGE_TEXT = 'same administrator lineage — not independently verified';
/** The line beside the "Sign in with Google to approve" button: whether Google sign-in is set up on this install. */
export function googleSignInLine(cfg) {
  if (!cfg) return 'Checking whether Google sign-in is set up…';
  if (!cfg.available) return 'Google sign-in is not set up on this install (GOOGLE_OIDC_CLIENT_ID is not set), so no sign-off can be independently verified: two people of this install are always one administrator lineage.';
  // round 29 (ruling 1): a Google account counts only once the owner bound it to a named person
  if (cfg.signOffs === false) return 'Google sign-offs are refused on this install: no Google account is bound to a named person yet (the owner sets GOOGLE_OIDC_SIGNERS="<google sub>=<Name>"). Anyone can make a Google account, so an unbound one proves nothing about who signed.';
  return 'Two people of this install are one administrator lineage. Sign in with Google to make an independent sign-off: it counts only from a Google account the owner bound to a named person, who is not you, not in your lineage and not the other signer. Two Google sign-offs carried in by the same admin are still one lineage.';
}
/** The body of a Google sign-off: the request's own fields plus the ID token and the nonce it was issued for. */
export const googleSignOffBody = (body, idToken, nonce) => ({ ...body, googleIdToken: idToken, googleNonce: nonce });
export const GSI_SCRIPT = 'https://accounts.google.com/gsi/client';
