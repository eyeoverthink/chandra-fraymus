import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR } from '../server/config.js';
import { createEntity, setComponent, setStatus, getComponent, getEntity, entityLog } from '../server/cast/store.js';
import { allowedVoices } from '../server/media/voices.js';
import { voiceInstruct, designCandidates, chooseVoice } from '../server/cast/voice.js';

const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(40, 1)]);
const posts = [];
let server, base;
before(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      posts.push({ url: req.url, body: Buffer.concat(chunks).toString('latin1') });
      if (req.url === '/generate') { res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(WAV); }
      else if (req.url === '/profiles') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'prof-123' })); }
      else { res.writeHead(404); res.end(); }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

function person(name) {
  const { id } = createEntity({ kind: 'person', name });
  setComponent(id, 'identity', { name, age: '60', presentation: 'man', history: 'Grew up on the docks and learned to fix engines before he could read.', temperament: 'gruff' });
  setStatus(id, 'building');
  return id;
}

test('voiceInstruct uses only gender, age, pitch, style, accent', () => {
  const s = voiceInstruct({ age: '60', presentation: 'a 60-year-old man, gravelly, British', temperament: 'cheerful and stubborn' });
  assert.match(s, /male/); assert.match(s, /elderly/); assert.match(s, /british accent/); assert.match(s, /low pitch/);
  assert.doesNotMatch(s, /cheerful|stubborn/);
});

test('three candidates with distinct seeds are written and logged; status stays building', async () => {
  const id = person('Tom Harbor');
  const c = await designCandidates(id, { base, fetchImpl: fetch });
  assert.equal(c.length, 3);
  assert.equal(new Set(c.map(x => x.seed)).size, 3);
  for (const x of c) assert.ok(existsSync(x.file));
  assert.ok(c[0].file.includes(join('cast', id)));
  assert.equal(getEntity(id).status, 'building');
  assert.ok(entityLog(id).some(l => l.action === 'voice_candidates'));
});

test('chooseVoice posts the chosen WAV, fixes the component, and the name becomes allowed', async () => {
  const id = person('Ada Wells');
  await designCandidates(id, { base });
  posts.length = 0;
  const r = await chooseVoice(id, 2, { base });
  assert.equal(r.profileId, 'prof-123'); assert.match(r.name, /^cast-ada-wells-[0-9a-f]{6}$/); assert.equal(r.existed, false);
  const p = posts.find(x => x.url === '/profiles');
  assert.match(p.body, /name="kind"\r\n\r\nclone/);   // design profiles need vd_states (VoiceStudio 422, 2026-12-06)
  assert.match(p.body, /cast-ada-wells-/);
  const v = getComponent(id, 'voice');
  assert.equal(v.profileId, 'prof-123'); assert.equal(v.name, r.name); assert.ok(v.seed); assert.ok(v.instruct); assert.ok(v.sample);
  assert.ok(existsSync(join(DATA_DIR, v.sample)));
  assert.ok(allowedVoices().has(r.name));
  assert.ok(allowedVoices().has('vaughn-one') && allowedVoices().has('overlord'));
});

test('VoiceStudio down: no throw, an error, and voice_failed logged', async () => {
  const id = person('Nell Fox');
  const r = await designCandidates(id, { base: 'http://127.0.0.1:1' });
  assert.ok(r.error);
  assert.ok(entityLog(id).some(l => l.action === 'voice_failed'));
});
