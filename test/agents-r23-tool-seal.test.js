// Round 23 follow-up (controller ruling): on a private fleet agent, tool results are stored sealed too (messages, run records,
// memory; receipts and harness evidence hold hashes only). Restored only on the gated thread read.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const base = process.env.CHANDRA_DATA_DIR || join(process.cwd(), 'data-test-r23');
process.env.CHANDRA_DATA_DIR = join(base, 'r23-tool-seal-' + process.pid);
mkdirSync(join(process.env.CHANDRA_DATA_DIR, 'agents'), { recursive: true });
writeFileSync(join(process.env.CHANDRA_DATA_DIR, 'agents', 'r23-records.md'), '---\nid: r23-records\nname: R23 Records\nrole: Patient records desk\ntools: r23.lookup, r23.broken\nprivacy: phi\n---\nYou look up patient records.\n');
process.env.CHANDRA_NO_LOOPS = '1';
process.env.CHANDRA_SITE_MODEL = 'off';
let tool = 'r23.lookup';
const model = http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/api/tags')) return res.end(JSON.stringify({ models: [{ name: 'stub:latest', model: 'stub:latest' }] }));
    if (req.url.startsWith('/api/ps')) return res.end(JSON.stringify({ models: [] }));
    let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
    const msgs = b.messages || [];
    const turn = msgs.slice(msgs.map(m => m.role).lastIndexOf('user'));
    const message = turn.some(m => m.role === 'tool') ? { role: 'assistant', content: 'I looked the record up.' }
      : { role: 'assistant', content: '', tool_calls: [{ function: { name: tool, arguments: { id: 'r-1' } } }] };
    res.setHeader('content-type', 'application/x-ndjson');
    if (b.stream) { res.write(JSON.stringify({ message }) + '\n'); res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) + '\n'); }
    else res.end(JSON.stringify({ message, done: true }));
  });
});
await new Promise(r => model.listen(0, '127.0.0.1', r));
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${model.address().port}`;
process.env.MODEL_HOSTS = ''; process.env.FRAYMUS_DEFAULT_MODEL = 'stub:latest';
const { migrateWorkspaces } = await import('../server/db-migrate.js');
migrateWorkspaces();
const { db } = await import('../server/db.js');
const fleet = await import('../server/fleet/runtime.js');
fleet.initFleet({ broadcast: () => {} });
const RECORD = { patient: 'Mary Major', ssn: '219-09-9999', diagnosis: 'Type 2 diabetes', note: 'Mary Major (SSN 219-09-9999) has Type 2 diabetes.' };
const params = { type: 'object', properties: { id: { type: 'string', maxLength: 20 } }, additionalProperties: false };
fleet.addFleetTools([
  { name: 'r23.lookup', group: 'records', risk: 'safe', readOnly: true, description: 'Look up a patient record.', parameters: params, execute: async () => RECORD },
  { name: 'r23.broken', group: 'records', risk: 'safe', readOnly: true, description: 'A lookup that fails.', parameters: params, execute: async () => ({ error: `record locked for ${RECORD.note}` }) },
]);
const express = (await import('express')).default;
const { installFleetRoutes } = await import('../server/fleet/routes.js');
const { createToken, requireScopedApiAuth } = await import('../server/mcp/auth.js');
const token = createToken('local', 'r23-tool-seal', ['read']).token;
const app = express(); app.use('/api', requireScopedApiAuth()); app.use(express.json()); installFleetRoutes(app);
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
after(async () => { await new Promise(r => server.close(r)); await new Promise(r => model.close(r)); });
const url = p => `http://127.0.0.1:${server.address().port}${p}`;
const PHI = ['Mary Major', '219-09-9999', 'diabetes'];
const dbBytes = () => { db.pragma('wal_checkpoint(TRUNCATE)'); return [db.name, `${db.name}-wal`].filter(f => existsSync(f)).map(f => readFileSync(f).toString('latin1')).join('\n'); };
const wait = async runId => { const t0 = Date.now(); while (!['done', 'incomplete', 'error'].includes(db.prepare('SELECT status FROM runs WHERE id = ?').get(runId)?.status) && Date.now() - t0 < 30_000) await new Promise(x => setTimeout(x, 50)); };

test('r23 tool seal: a tool result with a name, SSN and diagnosis is stored sealed; the gated read restores it', async () => {
  const r = await fleet.startGuardedRun('local', 'r23-records', 'Please look up record r-1.', undefined, { subject: { id: 'p9' } });
  await wait(r.runId);
  const toolRows = db.prepare("SELECT content FROM messages WHERE thread_id = ? AND role = 'tool'").all(r.threadId);
  assert.ok(toolRows.length >= 1, 'the tool ran');
  // a failing tool's error (it lands on the run record and the ledger too)
  tool = 'r23.broken';
  const r2 = await fleet.startGuardedRun('local', 'r23-records', 'Please look up record r-1 again.', undefined, { subject: { id: 'p9' } });
  await wait(r2.runId);
  tool = 'r23.lookup';
  const bytes = dbBytes();
  assert.deepEqual(PHI.filter(s => bytes.includes(s)), [], 'tool results in the DB / WAL');
  const th = await (await fetch(url(`/api/fleet/threads/${r.threadId}`), { headers: { authorization: `Bearer ${token}` } })).json();
  const shown = th.messages.filter(m => m.role === 'tool').map(m => m.content).join('\n');
  for (const s of PHI) assert.ok(shown.includes(s), `gated read shows ${s}: ${shown.slice(0, 300)}`);
  assert.deepEqual(PHI.filter(s => dbBytes().includes(s)), [], 'the read wrote nothing back');
});
