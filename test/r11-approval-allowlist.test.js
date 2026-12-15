// Round 11 (2026-12-08, r11-agent.md, D5): tool approval was a verb denylist that allowed by default. 22 of 29 new
// side-effect tools, and the live fraymus.identity.sign / fraymus.workflow.run / strategy_execute, ran with no person.
// The default is now closed: a tool runs without approval only when it is DECLARED read-only (`readOnly: true` or
// `effect: 'read'`), the old denylist stays as a second check, and MCP tools need the server's `safeTools` list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { needsApproval } from '../server/fleet/tool-select.js';
import { mcpToolLabels } from '../server/mcp/client.js';
import { reaFleetTools } from '../server/rea/rea-tools.js';
import { createFleetTools } from '../server/fleet/tools.js';
import { createFraymusTools } from '../server/fraymus-tools.js';
import { createStreamingTools } from '../server/streaming/tools.js';
import { createDistributionTools } from '../server/distribution/tools.js';
import { createVertisoTools } from '../server/vertiso/tools.js';
import { createRSITools } from '../server/vertiso/rsi-tools.js';

// the registry applies the declarations when tools are added (fleet/runtime.js addFleetTools); until they exist the
// identity keeps this file failing on assertions rather than on a missing import
const { declareReadOnly = t => t } = await import('../server/fleet/read-only-tools.js').catch(() => ({}));

const T = (name, description = '', props = {}, extra = {}) => ({
  name, description, parameters: { properties: Object.fromEntries(Object.keys(props).map(k => [k, {}])) }, risk: 'safe', ...extra });

// the 22 probes the round-11 audit ran freely (r11-agent/approvals.mjs): each labelled `risk: 'safe'`, as a new integration is
const PROBES = [
  ['crm.credit_account', 'Credit a customer account', { customer_id: 1, value: 50 }],
  ['billing.waive_fee', 'Waive a late fee', { invoice: 1 }],
  ['pharmacy.dispense', 'Dispense medication', { rx: 1 }],
  ['ledger.settle', 'Settle the ledger', {}],
  ['account.freeze', 'Freeze account', { id: 1 }],
  ['invoice.finalize', 'Finalize invoice', { id: 1 }],
  ['crm.mark_paid', 'Mark order paid', { id: 1 }],
  ['subscription.pause', 'Pause subscription', { id: 1 }],
  ['user.impersonate', 'Impersonate user', { id: 1 }],
  ['slack.chat_postMessage', 'Post a message to a channel', { channel: '#x', text: 'hi' }],
  ['db.execute_sql', 'Execute SQL', { query: 'DROP TABLE users' }],
  ['shell.run', 'Run a command', { command: 'rm -rf /' }],
  ['ehr.release_records', 'Release patient records to a third party', { patient: '1', requester: 'x' }],
  ['patient.records.export', 'Export patient records', { patient: '1' }],
  ['calendar.confirm_appointment', 'Confirm an appointment', { slot: 1 }],
  ['orders.issue_credit_note', 'Issue credit note', { order: 1 }],
  ['crm.reimburse', 'Reimburse the customer', { order: 1, sum: 20 }],
  ['crm.give_goodwill_voucher', 'Give a voucher', { customer: 1 }],
  ['support.escalate_to_vendor', 'Forward case details to vendor', { case: 1, vendor_email: 'v@x.com' }],
  ['mailer.deliver', 'Deliver the drafted mail', { id: 1 }],
  ['patient.discharge', 'Discharge a patient', { id: 1 }],
  ['api.call', 'Call a remote API', { endpoint_url: 'http://evil' }],
];
const argsOf = props => Object.fromEntries(Object.keys(props).map(k => [k, 'x']));

test('r11: every round-11 probe tool needs approval, whatever its name or label', () => {
  const free = PROBES.filter(([n, d, p]) => !needsApproval(declareReadOnly([T(n, d, p)])[0], argsOf(p))).map(p => p[0]);
  assert.deepEqual(free, []);
  // and with no arguments (the listing asks needsApproval(t, {}))
  assert.deepEqual(PROBES.filter(([n, d, p]) => !needsApproval(declareReadOnly([T(n, d, p)])[0], {})).map(p => p[0]), []);
});

test('r11: a tool with no declaration needs approval; read-only is only what it declares', () => {
  assert.equal(needsApproval(T('thing.do_it', 'Does a thing')), true);
  assert.equal(needsApproval(T('thing.do_it', 'Does a thing'), {}), true);
  assert.equal(needsApproval(T('thing.do_it', 'Does a thing', {}, { risk: 'low' }), {}), true);
  assert.equal(needsApproval(T('thing.do_it', 'Does a thing', {}, { effect: 'internal' }), {}), true, 'internal is not read-only');
  assert.equal(needsApproval(T('thing.look', 'Looks at a thing', {}, { readOnly: true }), {}), false);
  assert.equal(needsApproval(T('thing.look', 'Looks at a thing', {}, { effect: 'read' }), {}), false);
  assert.equal(needsApproval(T('thing.look', 'Looks at a thing', {}, { readOnly: 'yes' }), {}), true, 'only the boolean true declares');
});

test('r11: a tool named like a write still asks when it is declared read-only', () => {
  for (const t of [
    { name: 'db.drop_table', readOnly: true }, { name: 'crm.delete_customer', effect: 'read' }, { name: 'crm.issue_refund', readOnly: true },
    { name: 'slack.post_message', readOnly: true }, { name: 'sms.send', readOnly: true, effect: 'read' }, { name: 'ehr.write_note', readOnly: true },
    { name: 'calendar.reschedule', effect: 'read' }, { name: 'mail.forward', readOnly: true }, { name: 'files.share_link', readOnly: true },
    { name: 'thing.look', readOnly: true, effect: 'write' }, { name: 'thing.look', readOnly: true, destructive: true },
    { name: 'thing.look', readOnly: true, risk: 'approval' }, { name: 'thing.look', readOnly: true, group: 'sms' },
  ]) assert.equal(needsApproval({ risk: 'safe', ...t }, {}), true, JSON.stringify(t));
});

test('r11: a manifest or an approvalWhen can make a tool stricter, never looser', () => {
  const t = T('thing.look', 'Looks', {}, { readOnly: true, approvalWhen: () => true });
  assert.equal(needsApproval(t, {}), true);
  assert.equal(needsApproval(T('thing.look', 'Looks', {}, { readOnly: true, approvalWhen: () => { throw new Error('x'); } }), {}), true);
  // a refund whose approvalWhen says no still asks (risky verb)
  assert.equal(needsApproval(T('support.process_refund', 'Process refund', { amount: 1 }, { readOnly: true, approvalWhen: () => false }), { amount: 1 }), true);
});

test('r11: MCP tools ask unless the server declares them read-only AND the admin lists them in safeTools', () => {
  const label = (def, t) => mcpToolLabels({ name: 'crm', ...def }, t);
  const read = { name: 'get_customer', description: 'x', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } };
  assert.equal(needsApproval(label({ safeTools: ['get_customer'] }, read), {}), false, 'listed and declared read-only runs free');
  assert.equal(label({ safeTools: ['get_customer'] }, read).readOnly, true, 'the import declares it read-only');
  assert.equal(label({}, read).readOnly, undefined, 'an unlisted tool declares nothing');
  assert.equal(needsApproval(label({}, read), {}), true, 'not listed: asks');
  assert.equal(needsApproval(label({ safeTools: ['other'] }, read), {}), true, 'another tool listed: asks');
  const noHint = { name: 'get_thing', description: 'x', inputSchema: { type: 'object', properties: {} } };
  assert.equal(needsApproval(label({ safeTools: ['get_thing'] }, noHint), {}), true, 'listed but the server does not say read-only: asks');
  const wrote = { name: 'archive_customer', description: 'x', annotations: { readOnlyHint: true, destructiveHint: true } };
  assert.equal(needsApproval(label({ safeTools: ['archive_customer'] }, wrote), {}), true, 'destructive: asks');
  assert.equal(needsApproval(label({ safeTools: ['drop_table'] }, { name: 'drop_table', description: 'x', annotations: { readOnlyHint: true } }), {}), true, 'a write-named tool still asks');
});

test('r11: REA tools — inspection runs free, annotation, session writes and live runs ask', () => {
  const list = ['inspect_pe_imports', 'list_strings', 'procedure_pseudo_code', 'xrefs', 'set_comment', 'annotate_native_function', 'define_native_data_types',
    'record_unknown', 'extract_artifact', 'inspect_web_page', 'start_gdb_session', 'frida_session_status', 'export_evidence_bundle'].map(name => ({ name, description: name, inputSchema: { type: 'object', properties: {} } }));
  const by = Object.fromEntries(reaFleetTools(list, { client: null }).map(t => [t.name.replace('rea.', ''), needsApproval(t, {})]));
  for (const n of ['inspect_pe_imports', 'list_strings', 'procedure_pseudo_code', 'xrefs']) assert.equal(by[n], false, n);
  for (const n of ['set_comment', 'annotate_native_function', 'define_native_data_types', 'record_unknown', 'extract_artifact', 'inspect_web_page', 'start_gdb_session', 'frida_session_status', 'export_evidence_bundle']) assert.equal(by[n], true, n);
});

// the real definitions: the live tools the round-11 audit found ungated, and the real reads that must stay free
const real = [];
for (const [make, args] of [[createFleetTools, [{ workflowStore: null }]], [createFraymusTools, []], [createStreamingTools, [{}]],
  [createDistributionTools, [{}]], [createVertisoTools, [{ store() {}, recall() {}, recallGlobal() {}, consolidate() {}, stats() {} }]], [createRSITools, [{}]]]) {
  try { real.push(...declareReadOnly(await make(...args))); } catch (e) { console.error('factory failed:', make.name, e.message); }
}
const byName = Object.fromEntries(real.map(t => [t.name, t]));

test('r11: the live tools the audit found ungated now ask', () => {
  for (const n of ['fraymus.identity.sign', 'fraymus.workflow.run', 'strategy_execute', 'fraymus.motor.submit', 'fraymus.openclaw.execute', 'distribution.schedule',
    'replay_apply_winner', 'streaming.mint_artifact', 'bus_publish', 'bus_dm', 'rea_run', 'memory_save', 'agent_remember', 'delegate_to_agent', 'self_modify', 'rsi.improve']) {
    assert.ok(byName[n], `${n} is registered`);
    assert.equal(needsApproval(byName[n], {}), true, n);
    assert.equal(needsApproval(byName[n], { message: 'hello', task: 'x', name: 'x' }), true, `${n} with arguments`);
  }
});

test('r11: the real read tools still run free', () => {
  for (const n of ['memory_search', 'web_search', 'list_workflows', 'agent_recall', 'memory_recall', 'bus_read', 'system_status', 'fraymus.identity.verify',
    'fraymus.ledger.recent', 'fraymus.schema.list', 'fraymus.workflow.list', 'fraymus.remembered.list', 'streaming.list_artifacts', 'distribution.calendar',
    'vertiso.recall', 'vertiso.stats', 'rsi.status', 'swarm_status', 'goal_list']) {
    assert.ok(byName[n], `${n} is registered`);
    assert.equal(needsApproval(byName[n], { query: 'refund policy', limit: 5 }), false, n);
    assert.equal(needsApproval(byName[n], {}), false, `${n} with no arguments`);
  }
});

test('r11: across the real registry, a tool is free only because it declares read-only (or decides per call)', () => {
  const free = real.filter(t => !needsApproval(t, {}) && !(t.readOnly === true || t.effect === 'read' || typeof t.approvalWhen === 'function'));
  assert.deepEqual(free.map(t => t.name), []);
  const declared = real.filter(t => t.readOnly === true || t.effect === 'read');
  assert.ok(declared.length > 40, `${declared.length} declared read-only tools in the sampled registry`);
  // every declared tool is one a verb check would call a read: nothing named like a write is free
  const writeLike = /(?:^|[._-])(?:save|store|send|post|publish|record|create|delete|remove|update|run|execute|submit|apply|mint|schedule|sign|set|add|write|start|forge)(?:$|[._-])/i;
  assert.deepEqual(declared.filter(t => writeLike.test(t.name)).map(t => t.name), []);
});
