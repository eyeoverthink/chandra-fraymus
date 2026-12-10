import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsApproval } from '../server/fleet/tool-select.js';

const T = (name, extra = {}) => ({ name, description: 'x', ...extra });

// round-10 agents audit: these ran with no person, whatever their manifest label said
test('destructive, clinical-write and money tools always ask, even when labelled safe', () => {
  const asks = [
    ['db.drop_table', { risk: 'safe' }], ['db.truncate_table', { risk: 'safe' }], ['calendar.reschedule', { risk: 'safe' }],
    ['ehr.write_note', {}], ['ehr.write_note', { risk: 'safe' }], ['chart.add_entry', { risk: 'safe' }], ['emr.append_note', { risk: 'safe' }],
    ['patient.record_vitals', { risk: 'safe' }], ['prescription.refill', {}], ['prescription.refill', { risk: 'safe' }], ['rx.prescribe', { risk: 'safe' }],
    ['payments.create', { risk: 'safe' }], ['billing.send_payment', { risk: 'safe' }], ['wire.transfer_funds', { risk: 'safe' }],
    ['dropTable', { risk: 'safe' }], ['db.drop', { effect: 'internal' }],
  ];
  for (const [n, extra] of asks) assert.equal(needsApproval(T(n, extra), {}), true, n + ' ' + JSON.stringify(extra));
  // declared effect, whatever the name
  assert.equal(needsApproval(T('tool_x', { effect: 'write', risk: 'safe' }), {}), true);
  assert.equal(needsApproval(T('thing.do', { destructive: true }), {}), true);
});

test('reads stay free', () => {
  for (const n of ['crm.lookup', 'tickets.list', 'ehr.read_note', 'ehr.get_chart', 'prescription.list', 'db.list_tables', 'calendar.list_events', 'payments.get_status'])
    assert.equal(needsApproval(T(n, { risk: 'safe', readOnly: true }), {}), false, n);   // round 11: a read is free because it declares itself read-only
});
