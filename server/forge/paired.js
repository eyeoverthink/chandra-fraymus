// Paired verdicts for the Model Forge bake-off: one candidate against the base, spec by spec.
import { signFlipP } from '../intelligence/memory-rank.js';

const keyOf = row => row?.spec ?? row?.name;

// spec -> score. Rows sharing a spec with a `seed` field score by passing seeds; a plain row scores 1 or 0.
function scoreBySpec(rows) {
  const scores = new Map();
  for (const row of rows || []) {
    const k = keyOf(row);
    if (k == null) continue;
    scores.set(k, (scores.get(k) ?? 0) + (row.pass === true ? 1 : 0));
  }
  return scores;
}

/**
 * `isOffHost(row)`: a row served (in part) by a machine other than the one the receipt names. Its spec is unpaired on both
 * sides, like a missing row, and is listed in `offHost`.
 */
export function pairedVerdict(baseRows, candRows, { isOffHost = null } = {}) {
  const off = new Set();
  if (typeof isOffHost === 'function') for (const row of [...(baseRows || []), ...(candRows || [])]) if (isOffHost(row) && keyOf(row) != null) off.add(keyOf(row));
  const base = scoreBySpec(baseRows), cand = scoreBySpec(candRows);
  const all = [...new Set([...base.keys(), ...cand.keys()])].sort();
  const unpaired = all.filter(k => !base.has(k) || !cand.has(k) || off.has(k));
  const paired = all.filter(k => base.has(k) && cand.has(k) && !off.has(k));
  const baseScores = paired.map(k => base.get(k)), candScores = paired.map(k => cand.get(k));
  let wins = 0, losses = 0, ties = 0;
  candScores.forEach((c, i) => { if (c > baseScores[i]) wins++; else if (c < baseScores[i]) losses++; else ties++; });
  const p = paired.length ? signFlipP(baseScores, candScores) : 1;
  const verdict = p < 0.05 && wins > losses ? 'better' : p < 0.05 && losses > wins ? 'worse' : 'inconclusive';
  return { n: paired.length, wins, losses, ties, p, verdict, unpaired, offHost: [...off].sort(), baseScores, candScores };
}
