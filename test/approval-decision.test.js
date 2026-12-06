import test from 'node:test';
import assert from 'node:assert/strict';
import { approvalDecision } from '../server/fleet/routes.js';

test('an approval runs only on an explicit yes: an empty body, a typo or an unknown word decides nothing', () => {
  assert.equal(approvalDecision({ approve: true }), true);
  assert.equal(approvalDecision({ approve: false }), false);
  assert.equal(approvalDecision({ decision: 'approve' }), true);
  assert.equal(approvalDecision({ decision: 'reject' }), false, 'the case that executed an email.send on 2026-12-05');
  assert.equal(approvalDecision({ decision: 'Deny' }), false);
  for (const body of [undefined, null, {}, { approve: 'yes' }, { approve: 1 }, { aprove: true }, { decision: 'maybe' }, { decision: '' }]) assert.equal(approvalDecision(body), null, JSON.stringify(body));
});
