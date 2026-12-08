// A keyframe is a signed, chained SVA-ER/1 receipt (kind "skin.keyframe") minted when a judge beat passes or a post is
// done. It uses the same chain and signing key as every other receipt, so verifyChain() covers it. The receipt holds
// ids, pass flags, scores and a hash of the reasons, never the reason text itself.
import { createHash } from 'node:crypto';
import { mintSvaEr1, canonical } from '@eyeoverthink/sva-gate/receipt';
import { appendChainedReceipt, signingKey } from '../fleet/receipts.js';

const sha = v => createHash('sha256').update(typeof v === 'string' ? v : canonical(v ?? null)).digest('hex');

// `outcome` (optional, e.g. { status: 'draft', blocked: true, category }) is signed with the verdicts. A verdict's
// `blocked` flag and `category` are kept; its reasons stay hashed (they can quote fetched text).
export function mintKeyframe({ skinId, beatId, itemKey, verdicts = [], take = 1, now = Date.now, outcome } = {}) {
  const t = now();
  const summary = verdicts.map(v => ({ id: v.id, kind: v.kind, pass: !!v.pass, ...(typeof v.score === 'number' ? { score: v.score } : {}),
    ...(v.notRun ? { notRun: true } : {}), ...(v.blocked ? { blocked: true } : {}), ...(typeof v.category === 'string' ? { category: v.category.slice(0, 60) } : {}) }));
  const rSan = { skinId, beatId, itemKey: String(itemKey ?? ''), take, verdicts: summary, reasonsSha256: sha(verdicts.map(v => v.reasons || [])),
    ...(outcome && typeof outcome === 'object' ? { outcome } : {}) };
  const events = [{ kind: 'skin.keyframe', ts: new Date(t).toISOString(), actor: 'chandra', data: { skinId, beatId, take, passed: summary.filter(v => v.pass).length, gates: summary.length } }];
  const k = signingKey();
  return appendChainedReceipt(
    { kind: 'skin.keyframe', runId: null, approvalId: null, agentId: null, toolCalls: 0, approvals: 0, refusals: 0, decision: 'pass', t },
    chain => mintSvaEr1({ agencyName: 'chandra-fraymus', missionId: `skin_${skinId}_${beatId}_${rSan.itemKey}_${take}`, rSan: { ...rSan, chain }, events, keypair: k }),
  );
}
