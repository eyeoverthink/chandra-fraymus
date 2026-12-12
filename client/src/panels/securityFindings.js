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
 */
export function confirmBody(root, note, s) {
  return { root, note, scanId: s?.scanId ?? null, codeHash: s?.codeHash ?? null, inventoryHash: s?.inventoryHash ?? null, optionsHash: s?.optionsHash ?? null };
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
  if (!f || !f.reviewState) return '';
  if (f.reviewState === 'pending') return `Pending second review: ${f.statusBy ? whoLabel(f.statusBy, f.statusVia) : 'one admin'} asked for "${statusMeta(f.status).label}". It stays in the open count until a different admin confirms.`;
  if (f.reviewState === 'confirmed') return `Confirmed by ${whoLabel(f.confirmedBy, f.confirmedVia)} after ${whoLabel(f.statusBy, f.statusVia)} asked.`;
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
