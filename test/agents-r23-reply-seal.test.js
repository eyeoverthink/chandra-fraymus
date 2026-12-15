// Round 23 follow-up (controller ruling): on a private fleet agent the agent's REPLY is stored sealed too. The model sees
// placeholders and its reply is unsealed for the run's tools and people; the stored row keeps the placeholders. Real values come back
// only at read time: an authorised thread read (behind the read gate) and the reply handed to the customer on their own channel.
// A reply carrying the patient's name, SSN and diagnosis leaves none of them in the SQLite file or its write-ahead log.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const base = process.env.CHANDRA_DATA_DIR || join(process.cwd(), 'data-test-r23');
process.env.CHANDRA_DATA_DIR = join(base, 'r23-reply-seal-' + process.pid);
mkdirSync(join(process.env.CHANDRA_DATA_DIR, 'agents'), { recursive: true });
writeFileSync(join(process.env.CHANDRA_DATA_DIR, 'agents', 'r23-private.md'), '---\nid: r23-private\nname: R23 Private\nrole: Patient front desk\ntools: none\nprivacy: phi\n---\nYou answer patients.\n');
process.env.CHANDRA_NO_LOOPS = '1';
process.env.CHANDRA_SITE_MODEL = 'off';
// the stub model echoes the (sealed) words it was sent, so the unsealed reply carries the patient's real values
const model = http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/api/tags')) return res.end(JSON.stringify({ models: [{ name: 'stub:latest', model: 'stub:latest' }] }));
    if (req.url.startsWith('/api/ps')) return res.end(JSON.stringify({ models: [] }));
    let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
    const user = [...(b.messages || [])].reverse().find(m => m.role === 'user');
    const message = { role: 'assistant', content: `Noted. On file: ${String(user?.content || '').replace(/^.*?My name is /s, '')}` };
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
const express = (await import('express')).default;
const { installFleetRoutes } = await import('../server/fleet/routes.js');
const { createToken, requireScopedApiAuth } = await import('../server/mcp/auth.js');
const { defaultReadRun } = await import('../server/phone/mcp.js');
const token = createToken('local', 'r23-reply-seal', ['read']).token;
const app = express(); app.use('/api', requireScopedApiAuth()); app.use(express.json()); installFleetRoutes(app);
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
after(async () => { await new Promise(r => server.close(r)); await new Promise(r => model.close(r)); });
const url = p => `http://127.0.0.1:${server.address().port}${p}`;

const PHI = ['Jane Roe', '123-45-6789', 'HIV'];
const dbBytes = () => {
  db.pragma('wal_checkpoint(TRUNCATE)');
  return [db.name, `${db.name}-wal`].filter(f => existsSync(f)).map(f => readFileSync(f).toString('latin1')).join('\n');
};

test('r23 reply seal: a private agent\'s reply with the name, SSN and diagnosis is stored sealed; authorised readers and the customer see the values', async () => {
  const r = await fleet.startGuardedRun('local', 'r23-private', 'My name is Jane Roe, my SSN is 123-45-6789 and I was diagnosed with HIV.', undefined, { subject: { id: 'p1', name: 'Jane Roe' } });
  const t0 = Date.now();
  while (!['done', 'incomplete', 'error'].includes(db.prepare('SELECT status FROM runs WHERE id = ?').get(r.runId)?.status) && Date.now() - t0 < 30_000) await new Promise(x => setTimeout(x, 50));
  const rows = db.prepare("SELECT content FROM messages WHERE thread_id = ? AND role = 'assistant'").all(r.threadId);
  assert.ok(rows.length >= 1, 'the agent replied');
  assert.match(rows.at(-1).content, /⟦/, `stored with placeholders: ${rows.at(-1).content}`);
  // nothing in the database file or the write-ahead log
  const bytes = dbBytes();
  assert.deepEqual(PHI.filter(s => bytes.includes(s)), [], 'restored values in the DB / WAL');
  // the authorised thread read (behind the read gate) shows the values
  const th = await (await fetch(url(`/api/fleet/threads/${r.threadId}`), { headers: { authorization: `Bearer ${token}` } })).json();
  const shown = th.messages.filter(m => m.role === 'assistant').at(-1).content;
  for (const s of PHI) assert.ok(shown.includes(s), `thread read shows ${s}: ${shown}`);
  assert.equal((await fetch(url(`/api/fleet/threads/${r.threadId}`))).status, 403, 'tokenless read refused');
  // the reply handed to the customer on their own channel (the phone relay's reader) shows the values
  const out = await defaultReadRun(r.runId);
  for (const s of PHI) assert.ok(String(out.reply).includes(s), `customer reply shows ${s}: ${out.reply}`);
  // still nothing written back
  const after2 = dbBytes();
  assert.deepEqual(PHI.filter(s => after2.includes(s)), [], 'reads never write the values back');
});
