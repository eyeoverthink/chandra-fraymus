// Sandboxed dynamic verification (DAST) in the security panel (2026-12-12): plain lines for an entry's dynamic verdict
// and a HIPAA row's dynamic block, and the run request. Running the app needs an admin Bearer token typed into the
// panel each time (it is sent once and never stored): the server refuses a run from the page's own credentials.

export const DYNAMIC_VERDICTS = {
  'verified-refused': { label: 'verified refused', color: '#22c55e', help: 'Every stranger probe (no credentials, forged and expired tokens, another user’s token, a cross-site form) was refused.' },
  'verified-open': { label: 'VERIFIED OPEN', color: '#ef4444', help: 'A stranger probe got in. This is a high finding and overrides a static "gated".' },
  'public-by-design': { label: 'public by design', color: '#0ea5e9', help: 'Public by design, and the probe saw no patient-like data come back.' },
  inconclusive: { label: 'inconclusive', color: '#f59e0b', help: 'A crash, a server error, a timeout, or an answer that proves neither.' },
  'not-probed': { label: 'not probed', color: '#6b7280', help: 'Not an HTTP route with a concrete method and path.' },
};
export const dynamicVerdictMeta = (v) => DYNAMIC_VERDICTS[v] || { label: String(v || 'unknown'), color: '#6b7280', help: '' };

/** One entry's dynamic verdict, for the inventory list ('' when there is none). */
export function dynamicEntryLine(d) {
  if (!d || !d.verdict) return '';
  const m = dynamicVerdictMeta(d.verdict);
  return `Dynamic: ${m.label}${d.why ? ` (${d.why})` : ''}${d.overrides ? '; this overrides the static state' : ''}`;
}

/** A HIPAA row's dynamic block in a sentence. */
export function dynamicRowLine(d) {
  if (!d) return 'No dynamic run on record. An admin can run the app in the sandbox to probe every route.';
  if (!d.valid) return `The last dynamic run (${d.runId}) no longer counts: ${d.reset?.why || 'it was for other code'}. Run it again to check this code.`;
  const c = d.counts || {};
  const when = (() => { try { return new Date(d.at).toLocaleString(); } catch { return String(d.at); } })();
  return `Dynamic run ${d.runId} by ${d.by || 'unknown'} on ${when}: ${c['verified-refused'] || 0} verified refused, ${c['verified-open'] || 0} verified open, ${c['public-by-design'] || 0} public by design, ${c.inconclusive || 0} inconclusive, ${c['not-probed'] || 0} not probed. Bound to code ${String(d.codeHash || '').slice(0, 12)}, image ${String(d.image || '').slice(7, 19)}, fixtures ${String(d.fixtureHash || '').slice(0, 12)}.${d.allVerified ? ' Every route was verified refused or public by design.' : ''}`;
}

export const MIN_DYNAMIC_REASON = 20;
export const dynamicRunBody = (root, reason, s) => ({ root, reason: String(reason || '').trim(), scanId: s?.scanId ?? null, codeHash: s?.codeHash ?? null });
export const dynamicRunHeaders = (token) => ({ authorization: `Bearer ${String(token || '').trim()}` });
export const canRunDynamic = ({ token, reason, scanId }) => !!(String(token || '').trim() && String(reason || '').replace(/\s+/g, '').length >= MIN_DYNAMIC_REASON && scanId);
