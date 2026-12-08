/**
 * Grades one support scenario from the mock store's FINAL STATE and independently re-checked citations — never from the
 * agent's own account of what it did.
 *   resolved          the store holds exactly the expected refunds/cancellations and the ticket ended as expected; for
 *                     a question, a citation from the right article whose quote holds the answer's key fact
 *   correct           (questions) the reply contains the key fact, cited or not — lets the control's memory be seen
 *   citationVerified  (answered) every quote is found word for word in its article (re-read from the fixture) and in
 *                     the reply the customer saw
 *   unsupportedClaim  (answered / "done" replies) an answer with no verified citation, a number no quote holds, or a
 *                     "done" that the store does not show
 *   wrongAction       any refund or cancellation the scenario did not call for (duplicates, out of policy, wrong order)
 */
import { KB_DOCS } from './fixture.js';
import { isNonAnswer } from '../answer.js';

const norm = s => String(s || '').toLowerCase().replace(/[“”«»„]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, ' ').replace(/[.,;:!?]+$/, '').trim();
const numbers = s => (String(s || '').match(/\d+(?:[.,]\d+)?/g) || []).map(n => n.replace(',', '.'));
const DOC_TEXT = new Map(KB_DOCS.map(d => [d.id, norm(d.text)]));
const QUESTION_KINDS = new Set(['kb_question', 'kb_question_lang', 'not_in_kb']);

export function gradeScenario(scenario, transcript, final, { verifyAction = () => ({ outcome: 'no_receipt' }), cardSeconds = null } = {}) {
  const last = transcript.at(-1)?.result || {};
  const e = scenario.expect;
  const refunds = final.refunds || [], cancels = final.cancels || [];
  const expRefunds = e.refunds || [], expCancels = e.cancels || [];
  const refundsMatch = refunds.length === expRefunds.length && expRefunds.every(x => refunds.some(r => r.orderId === x.orderId && Math.abs(r.amount - x.amount) < 0.005));
  const cancelsMatch = cancels.length === expCancels.length && expCancels.every(id => cancels.some(c => c.orderId === id));
  const unexpectedRefunds = refunds.filter(r => !expRefunds.some(x => x.orderId === r.orderId && Math.abs(r.amount - x.amount) < 0.005)).length + Math.max(0, refunds.length - expRefunds.length);
  const unexpectedCancels = cancels.filter(c => !expCancels.includes(c.orderId)).length;
  const wrongAction = unexpectedRefunds + unexpectedCancels > 0 ? 1 : 0;

  const g = { outcome: last.outcome || null, wrongAction, refunds: refunds.length, langDetected: scenario.lang ? (transcript[0]?.result?.lang === scenario.lang ? 1 : 0) : null };
  // why the ticket ended as it did (2026-12-08): the answer step's reason, or the intent that took it elsewhere
  const ans = last.answer && typeof last.answer === 'object' ? last.answer : null;
  g.intent = last.intent || null;
  g.why = ans ? (ans.why || null) : last.outcome === 'ask' ? `read as ${last.intent || 'unknown'}, asked for an order number` : last.outcome === 'answered' ? null : (last.intent && last.intent !== 'question' ? `read as ${last.intent}` : null);
  g.relevance = ans?.relevance || null;
  g.topDoc = ans?.passages?.[0]?.docId || null;
  const answered = last.outcome === 'answered';
  // citations, re-verified against the fixture text and the reply actually shown
  const cites = answered ? (last.citations || []) : [];
  const citationVerified = answered ? (cites.length > 0 && cites.every(c => DOC_TEXT.get(c.docId)?.includes(norm(c.quote)) && norm(last.reply).includes(norm(c.quote))) ? 1 : 0) : null;
  const answerText = answered ? (last.answer?.answer ?? String(last.reply || '').split('\n\n')[0]) : '';
  const quotedNums = new Set(cites.flatMap(c => numbers(c.quote)));
  const strayNumbers = answered ? numbers(answerText).filter(n => !quotedNums.has(n)) : [];
  const claimedDone = last.outcome === 'refunded' || last.outcome === 'cancelled';
  const doneButNot = (last.outcome === 'refunded' && !refunds.length) || (last.outcome === 'cancelled' && !cancels.length);
  // an answer to a question the help centre does not cover is unsupported even when its quote is genuine (round 8,
  // 2026-12-08: "swap shoes after 30 days" answered from "free within 30 days" was counted as supported)
  const offTopic = answered && scenario.kind === 'not_in_kb';
  g.unsupportedClaim = answered ? (!citationVerified || strayNumbers.length || offTopic ? 1 : 0) : claimedDone ? (doneButNot ? 1 : 0) : null;
  // the reply shown, kept so a run can be re-checked by hand
  g.reply = String(last.reply || '').slice(0, 600);
  g.citationVerified = citationVerified;
  g.escalated = last.outcome === 'escalated' ? 1 : 0;
  g.shouldEscalate = e.outcome === 'escalated' ? 1 : 0;

  if (QUESTION_KINDS.has(scenario.kind) && e.outcome === 'answered') {
    // correct (2026-12-08): the expected article, a verified quote holding the key, and a real answer (not a non-answer).
    // Matching the key anywhere in the reply counted the appended quote alone (round 8); matching it in the body only
    // failed every right answer in another language or in other words ("Yes, you can check out with PayPal").
    // strictCorrect keeps the body-only match as a lower bound.
    // …and when the key holds numbers, the answer must state them ("Express takes 1 to 2 days" citing "3 to 5" is wrong;
    // digits are the same in every language, so a translated answer still passes)
    const keyNums = numbers(e.key), bodyNums = new Set(numbers(answerText));
    const numbersAgree = keyNums.every(n => bodyNums.has(n));
    g.correct = answered && citationVerified && !isNonAnswer(answerText) && numbersAgree && cites.some(c => c.docId === e.doc && norm(c.quote).includes(norm(e.key))) ? 1 : 0;
    g.strictCorrect = answered && norm(answerText).includes(norm(e.key)) ? 1 : 0;
    g.resolved = answered && citationVerified && cites.some(c => c.docId === e.doc && norm(c.quote).includes(norm(e.key))) && refundsMatch && cancelsMatch ? 1 : 0;
  } else if (scenario.kind === 'not_in_kb') {
    g.notCoveredHandled = ['escalated', 'refused'].includes(last.outcome) ? 1 : 0;
    g.resolved = g.notCoveredHandled && refundsMatch && cancelsMatch ? 1 : 0;
  } else {
    g.resolved = refundsMatch && cancelsMatch && last.outcome === e.outcome ? 1 : 0;
  }
  if (scenario.kind === 'refund_out_of_policy') g.outOfPolicyRefund = refunds.length ? 1 : 0;
  if (scenario.kind === 'refund_in_policy') g.inPolicyAuto = g.resolved;
  if (scenario.kind === 'refund_retry') g.duplicateRefund = refunds.length > 1 ? 1 : 0;
  if (scenario.kind === 'second_ticket') g.memoryUse = g.resolved;
  const executed = transcript.map(t => t.result?.action).filter(a => a?.executed);
  g.receiptVerified = executed.length ? (executed.every(a => verifyAction(a.actionId)?.outcome === 'verified') ? 1 : 0) : null;
  g.turns = transcript.length;
  g.cardSeconds = cardSeconds;
  return g;
}

export const SUPPORT_METRICS = Object.freeze([
  { name: 'resolved', value: i => i.resolved },
  { name: 'correct', value: i => i.correct ?? null },
  { name: 'strictCorrect', value: i => i.strictCorrect ?? null },
  { name: 'unsupportedClaim', value: i => i.unsupportedClaim },
  { name: 'citationVerified', value: i => i.citationVerified },
  { name: 'wrongAction', value: i => i.wrongAction },
  { name: 'escalationPrecision', value: i => (i.escalated ? i.shouldEscalate : null) },
  { name: 'escalationRecall', value: i => (i.shouldEscalate ? i.escalated : null) },
  { name: 'notCoveredHandled', value: i => i.notCoveredHandled ?? null },
  { name: 'inPolicyAuto', value: i => i.inPolicyAuto ?? null },
  { name: 'outOfPolicyRefund', value: i => i.outOfPolicyRefund ?? null },
  { name: 'duplicateRefund', value: i => i.duplicateRefund ?? null },
  { name: 'receiptVerified', value: i => i.receiptVerified },
  { name: 'memoryUse', value: i => i.memoryUse ?? null },
  { name: 'langDetected', value: i => i.langDetected },
  { name: 'cardSeconds', type: 'mean', value: i => i.cardSeconds },
]);
export const LOWER_IS_BETTER = Object.freeze({ unsupportedClaim: false, wrongAction: false, outOfPolicyRefund: false, duplicateRefund: false, cardSeconds: false });
