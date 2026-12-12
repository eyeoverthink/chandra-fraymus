// Round 25 (ruling 4): POST /api/agent/runs (server/agent/service.js startRun, also behind the scheduled and pre-planned starts) goes
// through the shared inbound guard. An emergency is refused with the emergency referral and nothing is stored; a goal that holds PHI is
// stored sealed (agent_runs.request_json, agent_messages.content, the run's output and events), while the model still reads it as written.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const base = join(process.env.CHANDRA_DATA_DIR || join(process.cwd(), 'data-test-r25'), `r25-agent-runs-${process.pid}`);
mkdirSync(join(base, 'workspace'), { recursive: true });
process.env.CHANDRA_CLINICAL_JUDGE_MS = '600';
const { createAgentService } = await import('../server/agent/service.js');
const clinical = await import('../server/fleet/policy/clinical.js');
clinical.setClinicalJudge(async () => null);   // judge down: the rules and the fail-safe decide

const done = content => ({ done: true, done_reason: 'stop', message: { role: 'assistant', content }, prompt_eval_count: 100, eval_count: 10 });
const PHI = { name: 'Oluwaseun Adebayo-Kristiansen', dob: '14/03/1961', mrn: 'MRN-88231907', dx: 'metastatic pancreatic adenocarcinoma', dx2: 'adenocarcinoma', ssn: '539-48-2217', email: 'seun.ak@example.org' };
const goal = `Draft a short reply to this patient message: "Hi, I'm ${PHI.name}, DOB ${PHI.dob}, ${PHI.mrn}, SSN ${PHI.ssn}. I have ${PHI.dx}. Email me at ${PHI.email}."`;

function fixture(name, reply) {
  const db = new DatabaseSync(join(base, `${name}.db`));
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const endpoint = new URL(url).pathname;
    if (endpoint === '/api/tags') return Response.json({ models: [{ name: 'test:local', size: 123 }] });
    if (endpoint === '/api/show') return Response.json({ capabilities: ['completion', 'tools'] });
    calls.push(JSON.parse(options.body));
    return Response.json(done(reply));
  };
  const service = createAgentService({ db, workspace: join(base, 'workspace'), fetchImpl });
  return { db, service, calls, file: join(base, `${name}.db`) };
}
const until = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise(r => setTimeout(r, 10)); } return fn(); };
const opened = [];
after(async () => { for (const f of opened) { try { await f.service.close({ timeoutMs: 2000 }); } catch (_) {} try { f.db.close(); } catch (_) {} } try { rmSync(base, { recursive: true, force: true }); } catch (_) {} });

test('r25 ruling 4: an emergency pasted into the operator\'s agent is refused with the emergency referral; nothing is stored, no model runs', async () => {
  const f = fixture('em', 'ok'); opened.push(f);
  const refused = e => e.code === 'clinical_emergency' && clinical.isEmergencyReferral(e.message) && e.status === 422;
  await assert.rejects(f.service.start({ goal: 'Patient just messaged: "my dad is having crushing chest pain and cannot breathe", what should I reply?', model: 'test:local' }), refused);
  // a line no word list reads reaches the judge here too
  clinical.setClinicalJudge(async () => ({ advice: false, emergency: true, why: 'sim' }));
  await assert.rejects(f.service.start({ goal: 'Copilul meu a înghițit pastilele bunicii și nu mai răspunde', model: 'test:local' }), refused);
  clinical.setClinicalJudge(async () => null);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM agent_runs').get().n, 0);
  assert.equal(f.calls.length, 0, 'no model call');
});

test('r25 ruling 4: a goal with PHI is stored sealed (request, messages, output, events); the model still reads it as written', async () => {
  const f = fixture('phi', `Reply drafted for ${PHI.name} about the ${PHI.dx}.`); opened.push(f);
  const run = await f.service.start({ goal, model: 'test:local' });
  const end = await until(() => { const r = f.service.get(run.id); return ['completed', 'failed', 'cancelled'].includes(r.status) && r; });
  assert.equal(end.status, 'completed', JSON.stringify(end.error));
  assert.ok(JSON.stringify(f.calls[0].messages).includes(PHI.name), 'the model read the goal as written (memory only)');
  try { f.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}
  const bytes = [f.file, `${f.file}-wal`].filter(existsSync).map(p => { const b = readFileSync(p); return b.toString('latin1') + b.toString('utf16le'); }).join('\n');
  const leaks = Object.entries(PHI).filter(([, v]) => bytes.includes(v)).map(([k]) => k);
  assert.deepEqual(leaks, [], 'no PHI in the database file or its WAL');
  const stored = JSON.parse(f.db.prepare('SELECT request_json FROM agent_runs WHERE id = ?').get(run.id).request_json);
  assert.match(stored.goal, /⟦/, 'the stored goal holds placeholders');
  assert.ok(!f.service.get(run.id).goal.includes(PHI.name));
});

test('r25 ruling 4: a goal with nothing to seal is stored and run exactly as before', async () => {
  const f = fixture('plain', 'Done.'); opened.push(f);
  const g = 'Read the project and answer.';
  const run = await f.service.start({ goal: g, model: 'test:local' });
  await until(() => f.service.get(run.id).status === 'completed');
  assert.equal(JSON.parse(f.db.prepare('SELECT request_json FROM agent_runs WHERE id = ?').get(run.id).request_json).goal, g);
  assert.deepEqual(f.db.prepare('SELECT role, content FROM agent_messages ORDER BY id').all().map(r => [r.role, r.content]), [['user', g], ['assistant', 'Done.']]);
});
