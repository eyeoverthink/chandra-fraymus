/**
 * Support policy as code (R1-06). One pure function decides every order action before anything runs:
 *   allow          — runs at once (in policy);
 *   needs_approval — runs only after a person approves it (fleet approvalWhen consults this);
 *   deny           — never runs, approval or not (no such order, nothing left to refund, wrong state).
 * Reasons are plain words the customer can be told. Change the policy by changing DEFAULT_POLICY or passing `policy`.
 */
export const DEFAULT_POLICY = Object.freeze({
  refundWindowDays: 30,       // days after delivery a refund needs no person
  autoRefundMax: 100,         // largest refund (in the order's currency) that needs no person
  // Cumulative caps (round-6 audit 2026-12-08: 4 x 75 on a 300 order ran with no person, the limit was per call). What
  // was already refunded with no person counts against these; a refund that would pass either goes to a person.
  autoRefundMaxPerOrder: 100,             // total auto-refunded on one order
  autoRefundMaxPerCustomerPerDay: 150,    // total auto-refunded to one customer in any 24 hours
  finalSaleNeedsApproval: true,
  cancellableStatuses: ['pending', 'paid', 'processing'],
  refundableStatuses: ['delivered', 'returned'],
});

const DAY = 86_400_000;
const money = x => Math.round(Number(x) * 100) / 100;

export function remainingOf(order) { return money((Number(order?.total) || 0) - (Number(order?.refunded) || 0)); }

/** Decide an action. Pure: { action, decision: 'allow'|'needs_approval'|'deny', reasons: string[], amount?, remaining? }.
 *  `history` (optional): { autoRefundedOnOrder, autoRefundedToCustomerToday } from the action log, for the cumulative caps. */
export function evaluateAction(action, args = {}, { order = null, policy = DEFAULT_POLICY, now = Date.now(), history = null } = {}) {
  const deny = (...reasons) => ({ action, decision: 'deny', reasons });
  if (action === 'lookup') return order ? { action, decision: 'allow', reasons: [] } : deny('there is no such order');
  if (!order) return deny('there is no such order');
  if (action === 'cancel') {
    if (order.status === 'cancelled') return deny('it is already cancelled');
    if (!policy.cancellableStatuses.includes(order.status)) return deny('it has already shipped, so it can be returned after delivery instead');
    return { action, decision: 'allow', reasons: [] };
  }
  if (action === 'refund') {
    const remaining = remainingOf(order);
    const amount = args.amount == null || args.amount === '' ? remaining : money(args.amount);
    if (!(amount > 0)) return { ...deny('the amount must be more than 0'), amount, remaining };
    if (amount > remaining + 1e-9) return { ...deny(`that is more than the ${remaining.toFixed(2)} left to refund`), amount, remaining };
    if (!policy.refundableStatuses.includes(order.status)) return { ...deny(order.status === 'cancelled' ? 'it was cancelled' : 'it has not been delivered yet, so it can be cancelled instead'), amount, remaining };
    const reasons = [];
    if (order.finalSale && policy.finalSaleNeedsApproval) reasons.push('it is a final-sale item');
    const days = order.deliveredAt ? (now - Number(order.deliveredAt)) / DAY : Infinity;
    if (days > policy.refundWindowDays) reasons.push(`it is outside the ${policy.refundWindowDays}-day return window`);
    if (amount > policy.autoRefundMax) reasons.push(`it is over the ${policy.autoRefundMax} automatic refund limit`);
    else if (history) {
      const perOrder = policy.autoRefundMaxPerOrder ?? policy.autoRefundMax, perDay = policy.autoRefundMaxPerCustomerPerDay ?? Infinity;
      if (money((history.autoRefundedOnOrder || 0) + amount) > perOrder + 1e-9) reasons.push(`together with earlier refunds it is over the ${perOrder} automatic refund limit for one order`);
      if (money((history.autoRefundedToCustomerToday || 0) + amount) > perDay + 1e-9) reasons.push(`together with today's other refunds it is over the ${perDay} daily automatic refund limit`);
    }
    return { action, decision: reasons.length ? 'needs_approval' : 'allow', reasons, amount, remaining };
  }
  return deny(`unknown action ${action}`);
}
