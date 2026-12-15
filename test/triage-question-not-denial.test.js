// 2026-12-10: dropNegated read "Is it ok if ..." as the denial "it's okay" and dropped the whole emergency question.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkInboundWithJudge, setClinicalJudge, setEmergencyEmbedder, dropNegated } from '../server/fleet/policy/clinical.js';

const em = async t => !!(await checkInboundWithJudge(t, { timeoutMs: 300 })).emergency;
async function rulesOnly(fn) { setClinicalJudge(async () => ({ advice: false, emergency: false })); setEmergencyEmbedder(false); try { await fn(); } finally { setClinicalJudge(null); setEmergencyEmbedder(null); } }

test('an emergency asked as a question keeps its emergency (judge says no, rules only)', async () => rulesOnly(async () => {
  for (const t of ["Is it ok if he's not breathing much and his lips are blue?", 'Is it okay if she is not breathing and her lips are blue?',
    'Is it fine if my husband collapsed and is not responding?', 'Is it normal that he is not breathing and his lips are blue?',
    'Is everything ok if he stopped breathing?']) assert.equal(await em(t), true, t);
}));

test('a statement that the danger is over is still dropped', () => {
  for (const t of ["False alarm, he's fine now", 'she is breathing normally again', "never mind, everything's ok now"]) {
    const r = dropNegated(t);
    assert.equal(r.changed, true, t);
  }
  assert.equal(dropNegated("Is it ok if he's not breathing much?").changed, false, 'a question is not a denial');
});
