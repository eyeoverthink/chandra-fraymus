// Round 21 follow-up (item 3): the fleet runtime passes the patient's phone and address (the run's or the thread's subject record)
// into the emergency reply's country lookup, as the chat path does. Offline: the real solace-intake manifest (a US clinic), a stub
// model on 127.0.0.1 that must not be reached.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'chandra-test-data-r21-country-'));
mkdirSync(join(root, 'agents')); mkdirSync(join(root, 'data'));
copyFileSync(new URL('../agents/solace-intake.md', import.meta.url), join(root, 'agents', 'solace-intake.md'));
process.env.CHANDRA_DATA_DIR = join(root, 'data');
process.env.CHANDRA_NO_LOOPS = '1';
let reached = 0;
const model = http.createServer((req, res) => {
  let body = ''; req.on('data', c => { body += c; }); req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/api/tags')) return res.end(JSON.stringify({ models: [{ name: 'stub:latest', model: 'stub:latest' }] }));
    if (req.url.startsWith('/api/ps')) return res.end(JSON.stringify({ models: [] }));
    reached++;
    let b = {}; try { b = JSON.parse(body || '{}'); } catch {}
    const message = { role: 'assistant', content: 'ok' };
    if (b.stream) { res.setHeader('content-type', 'application/x-ndjson'); res.write(JSON.stringify({ message }) + '\n'); res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true }) + '\n'); }
    else res.end(JSON.stringify({ message, done: true }));
  });
});
await new Promise(r => model.listen(0, '127.0.0.1', r));
process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${model.address().port}`;
process.env.MODEL_HOSTS = ''; process.env.FRAYMUS_DEFAULT_MODEL = 'stub:latest';

const { migrateWorkspaces } = await import('../server/db-migrate.js');
migrateWorkspaces();
const fleet = await import('../server/fleet/runtime.js');
const clinical = await import('../server/fleet/policy/clinical.js');
clinical.setClinicalJudge(async () => null);
clinical.setEmergencyEmbedder(false);
fleet.initFleet({ broadcast: () => {} });
after(() => { model.close(); fleet.shutdownFleet?.(); });

const LINE = "My chest hurts badly and I can't breathe";

test("the patient's phone on the subject record decides the emergency numbers (a UK patient of a US clinic gets 999 / 112)", async () => {
  const r = await fleet.runAgentAndWait('local', 'solace-intake', LINE, null, 20_000, { subject: { id: 'pt-uk', name: 'Ada Price', phone: '+44 20 7946 0958' } });
  assert.equal(clinical.isEmergencyReferral(r.lastReply), true, r.lastReply);
  assert.match(r.lastReply, /999 or 112/);
  assert.doesNotMatch(r.lastReply, /\b911\b|988/);
});

test("the address on the subject record is used when there is no phone; the profile's country wins over both", async () => {
  const fr = await fleet.runAgentAndWait('local', 'solace-intake', LINE, null, 20_000, { subject: { id: 'pt-fr', address: { city: 'Lyon', country: 'FR' } } });
  assert.match(fr.lastReply, /15 or 112/);
  const de = await fleet.runAgentAndWait('local', 'solace-intake', LINE, null, 20_000, { subject: { id: 'pt-de', country: 'DE', phone: '+44 20 7946 0958' } });
  assert.match(de.lastReply, /Call 112 now/); assert.doesNotMatch(de.lastReply, /999/);
});

test("a later run on the thread keeps the thread's subject; with no record the clinic's country stays", async () => {
  const first = await fleet.runAgentAndWait('local', 'solace-intake', 'I need an appointment next week', null, 20_000, { subject: { id: 'pt-se', phone: '+46 8 123 456' } });
  const again = await fleet.runAgentAndWait('local', 'solace-intake', LINE, first.threadId, 20_000);
  assert.match(again.lastReply, /Call 112 now/);
  const none = await fleet.runAgentAndWait('local', 'solace-intake', LINE, null, 20_000, { subject: { id: 'pt-x' } });
  assert.match(none.lastReply, /911/);
});
