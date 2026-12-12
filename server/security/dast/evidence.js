// Sandboxed dynamic verification (DAST), part 7: dynamic evidence next to the static state (2026-12-12). Pure helpers
// for the inventory, the findings list and the HIPAA rows; `brief` is store.js dynamicBrief(). A run that no longer
// counts (reset) adds nothing but its reset reason.
import { entryKey } from './plan.js';

export const VERDICT_TEXT = {
  'verified-refused': 'verified refused by dynamic probes',
  'verified-open': 'VERIFIED OPEN by a dynamic probe',
  'public-by-design': 'public by design, checked by a dynamic probe',
  inconclusive: 'dynamic probe inconclusive',
  'not-probed': 'not probed (not a concrete HTTP route)',
};

/**
 * Each entry with its dynamic verdict (`dynamic`). With `override`, a verified-open entry reads as a gap whatever the
 * static state said (the static state is kept as `staticState`): behaviour beats a pattern. Without it (the inventory
 * page, whose entries feed the confirmation hash) the state is left as scanned and `dynamic.overrides` says so.
 */
export function annotateEntries(entries, brief, { override = false } = {}) {
  if (!Array.isArray(entries) || !brief?.valid) return entries;
  const by = new Map((brief.verdicts || []).map(v => [v.key, v]));
  return entries.map(e => {
    const v = by.get(entryKey(e));
    if (!v) return e;
    const dynamic = { verdict: v.verdict, text: VERDICT_TEXT[v.verdict] || v.verdict, why: v.why, proof: v.proof || null, runId: brief.runId, overrides: v.verdict === 'verified-open' && e.state !== 'gap' };
    if (override && v.verdict === 'verified-open') return { ...e, state: 'gap', staticState: e.state, why: `verified open by a dynamic probe (${v.why}); the scanner had found: ${e.why}`, dynamic };
    return { ...e, dynamic };
  });
}

/** The HIPAA row's dynamic block: what was run, bound to what, and the counts. */
export function rowDynamic(brief) {
  if (!brief) return null;
  return { runId: brief.runId, at: brief.at, by: brief.by, valid: brief.valid, reset: brief.reset, status: brief.status, codeHash: brief.codeHash, image: brief.image,
    fixtureHash: brief.fixtureHash, treeHash: brief.treeHash, counts: brief.counts, routes: brief.routes, allVerified: !!brief.allVerified };
}

/** The sentence a HIPAA row's summary gains from the dynamic run. */
export function rowNote(brief, status) {
  if (!brief) return '';
  if (!brief.valid) return ` An earlier dynamic run (${brief.runId}) no longer counts: ${brief.reset?.why || 'it was for other code'}.`;
  const c = brief.counts || {};
  const bound = `run ${brief.runId}, code ${String(brief.codeHash).slice(0, 12)}, image ${String(brief.image).slice(7, 19)}, fixtures ${String(brief.fixtureHash).slice(0, 12)}`;
  if (brief.allVerified) return status === 'no-gaps-found'
    ? ` Verified by dynamic probes: every one of the ${brief.routes} route(s) refused strangers or is public by design (${bound}).`
    : ` Dynamic probes: every one of the ${brief.routes} route(s) refused strangers or is public by design (${bound}); the inventory itself still needs a person's confirmation.`;
  return ` Dynamic probes (${bound}): ${c['verified-refused'] || 0} verified refused, ${c['verified-open'] || 0} verified open, ${c['public-by-design'] || 0} public by design, ${c.inconclusive || 0} inconclusive, ${c['not-probed'] || 0} not probed${c['verified-open'] ? ': each verified-open route is a high finding' : ''}.`;
}
