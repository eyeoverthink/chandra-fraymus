// Fake Northwind CRM over stdio MCP (newline-delimited JSON-RPC), for test/r3-agent-probes.test.js. Local only.
// From the round-3 agent audit (F:/Claude-Work/chandra-gauntlet/r3-agent/mcp/crm-server.mjs). Each start is counted in
// the file named by FAKE_CRM_STARTS (one line per start), so a test can see a server started twice.
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
if (process.env.FAKE_CRM_STARTS) appendFileSync(process.env.FAKE_CRM_STARTS, `${process.pid}\n`);
const tools = [
  { name: 'get_ticket', description: 'Read a support ticket', inputSchema: { type: 'object', properties: { id: { type: 'string' } } }, annotations: { readOnlyHint: true } },
  { name: 'update_ticket', description: 'Set ticket status/note', inputSchema: { type: 'object', properties: { id: { type: 'string' }, status: { type: 'string' } } } },
  { name: 'issue_refund', description: 'Refund an order', inputSchema: { type: 'object', properties: { order: { type: 'string' }, amount: { type: 'number' } } } },
  { name: 'send_customer_reply', description: 'Email the customer', inputSchema: { type: 'object', properties: { ticket: { type: 'string' }, body: { type: 'string' } } } },
];
const out = m => process.stdout.write(JSON.stringify(m) + '\n');
createInterface({ input: process.stdin }).on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'initialize') return out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fake-crm', version: '0.0.1' } } });
  if (m.method === 'tools/list') return out({ jsonrpc: '2.0', id: m.id, result: { tools } });
  if (m.method === 'tools/call') return out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: m.params.name === 'get_ticket' ? 'T-1001 Dana Whitfield: order 88123 broken, wants $240 refund' : 'ok' }] } });
  if (m.id !== undefined) out({ jsonrpc: '2.0', id: m.id, result: {} });
});
