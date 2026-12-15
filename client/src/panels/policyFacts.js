// Round 22 (ruling 1): the rows the approval screen shows for a money card's policy facts (PolicyFacts.jsx renders them). Pure, so
// the test suite reads the same rows staff see. Every value comes from the store's order record, the store policy and the refunds
// already recorded (never from model text); amounts always carry their currency.
const money = (n, cur) => (n == null || !Number.isFinite(Number(n)) ? 'unknown' : `${Number(n).toFixed(2)} ${cur || ''}`.trim());

/** [[label, text]] for a card's policyFacts: status, refund window and days left, total, refunded, left, caps with room left,
 *  final sale, and the policy's verdict. [] when there are none. */
export function policyFactLines(f) {
  if (!f || typeof f !== 'object') return [];
  const cur = f.currency || '';
  const caps = f.caps || {};
  const capLine = (label, c) => (c && c.cap != null ? `${label}: ${money(c.cap, c.currency)}${c.used != null ? `, used ${money(c.used, c.currency)}` : ''}${c.left != null ? `, room left ${money(c.left, c.currency)}` : ''}` : null);
  const win = f.refundWindowDays == null ? 'no window set'
    : f.daysSinceDelivery == null ? `${f.refundWindowDays} days (delivery date unknown)`
    : `${f.refundWindowDays} days; ${f.daysSinceDelivery} since delivery; ${f.insideWindow ? `${f.daysLeftInWindow} day(s) left` : 'outside the window'}`;
  return [
    ['Status', f.orderStatus ?? 'unknown'],
    ['Refund window', win],
    ['Order total', money(f.orderTotal, cur)],
    ['Already refunded', money(f.alreadyRefunded, cur)],
    ['Left to refund', money(f.remaining, cur)],
    ['Caps', [capLine('per refund', caps.perRefund), capLine('per order', caps.perOrder), capLine('per customer per day', caps.perCustomerPerDay)].filter(Boolean).join(' · ') || 'none'],
    ...(f.finalSale ? [['Final sale', 'yes']] : []),
    ...(f.policyDecision ? [['Policy says', `${f.policyDecision === 'allow' ? 'allowed' : f.policyDecision === 'deny' ? 'refused' : 'a person decides'}${Array.isArray(f.policyReasons) && f.policyReasons.length ? ` (${f.policyReasons.join('; ')})` : ''}`]] : []),
  ];
}
