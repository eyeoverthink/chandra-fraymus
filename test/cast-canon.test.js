// Persona Forge 2 in the Cast: the nine canon personas, palettes as named colours, traits, and the Mender export
// with real SHA-256 hashes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { DATA_DIR } from '../server/config.js';
import { createToken, requireScopedApiAuth } from '../server/mcp/auth.js';
import { getEntity, setComponent } from '../server/cast/store.js';
import { installCastRoutes } from '../server/cast/routes.js';
import { CANON_PERSONAS, PERSONA_FIELDS, LOOK_FIELDS, hexName, ageFromBorn, personaToCast, validatePersona } from '../server/cast/persona.js';

const sha = b => createHash('sha256').update(b).digest('hex');
const TRAITS = ['rigor', 'empathy', 'chaos', 'taste', 'speed', 'skepticism'];

process.env.CHANDRA_REQUIRE_API_AUTH = '1';
const app = express();
app.use(express.json());
app.use('/api', requireScopedApiAuth());
installCastRoutes(app, { agents: [] });
app.use((e, _req, res, _next) => res.status(500).json({ error: e.message }));
const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${srv.address().port}`;
const NAME = 'cast-canon-test';
const readTok = createToken('canon-user', NAME, ['read']);
const adminTok = createToken('canon-user', NAME, ['admin']);
after(() => { db.prepare('DELETE FROM access_tokens WHERE name = ?').run(NAME); delete process.env.CHANDRA_REQUIRE_API_AUTH; srv.closeAllConnections?.(); srv.close(); });
const call = (method, path, tok, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok.token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });

test('born and hook are persona fields', () => {
  assert.ok(PERSONA_FIELDS.includes('born') && PERSONA_FIELDS.includes('hook'));
});

test('all 9 canon personas port with every field, word for word', () => {
  assert.equal(CANON_PERSONAS.length, 9);
  const names = CANON_PERSONAS.map(p => p.name.replace(/["]/g, ''));
  assert.deepEqual(names, ['Tamsin Wrey', 'Ikenna Nwachukwu', 'Kaveri Raghunathan', 'Mateo Quispe Mamani', 'June Mott', 'Ezra Morales-Kwan', 'Maren Lindholm', 'Devin Dev Brooks', 'Nyxia Nyx Sato']);
  for (const p of CANON_PERSONAS) {
    for (const k of ['born', 'from', 'genius', 'hook', 'secret', 'contradiction', 'leak', 'voice', 'archetype']) assert.ok(typeof p[k] === 'string' && p[k].length > 2, `${p.name}.${k}`);
    for (const t of TRAITS) assert.ok(Number.isInteger(p.traits[t]) && p.traits[t] >= 0 && p.traits[t] <= 100, `${p.name} trait ${t}`);
    assert.equal(validatePersona(p), null, `${p.name} validates`);
  }
  const tamsin = CANON_PERSONAS[0];
  assert.equal(tamsin.born, '29 Jan 2007');
  assert.equal(tamsin.from, 'Stromness, Orkney, Scotland');
  assert.equal(tamsin.hook, 'Counts waves in sevens, writes to dead mother in lighthouse log.');
  assert.equal(tamsin.secret, "Published best work under mother's maiden name.");
  assert.deepEqual(tamsin.traits, { rigor: 92, empathy: 78, chaos: 38, taste: 82, speed: 48, skepticism: 72 });
  const ezra = CANON_PERSONAS.find(p => p.name.startsWith('Ezra'));
  assert.equal(ezra.killSwitch, 'Would this still work if we deleted 80% of it?');
  assert.deepEqual(ezra.traits, { rigor: 96, empathy: 58, chaos: 22, taste: 94, speed: 68, skepticism: 88 });
});

test('age comes from born', () => {
  assert.equal(ageFromBorn('29 Jan 2007', new Date('2026-12-09T00:00:00Z')), 19);
  assert.equal(ageFromBorn('21 Dec 2006', new Date('2026-12-09T00:00:00Z')), 19);
  assert.equal(ageFromBorn('21 Dec 2006', new Date('2026-12-22T00:00:00Z')), 20);
  assert.equal(ageFromBorn('nonsense'), null);
});

test('canon palette hex becomes named colours in the look; the skin hex is never named', () => {
  assert.equal(hexName('#1d3b5a'), 'deep navy');
  assert.equal(hexName('#111111'), 'black');
  assert.equal(hexName('#1d3b5a'), hexName('#1D3B5A'));
  const SKIN_WORDS = /\b(skin|complexion|pale|fair|tan|tanned|olive|ebony|ivory|porcelain|caramel|bronze|dark-skinned|light-skinned|brown-skinned|freckle|freckles)\b/i;
  for (const p of CANON_PERSONAS) {
    const look = p.look;
    assert.ok(look, `${p.name} has a look`);
    for (const k of Object.keys(look)) assert.ok(LOOK_FIELDS.includes(k), `${p.name} look.${k} is a look field`);
    assert.equal(look.skin, undefined, `${p.name} has no skin field`);
    for (const k of ['presentation', 'age', 'build', 'face', 'hair', 'outfit', 'accessories', 'manner', 'lighting']) assert.ok(look[k], `${p.name} look.${k}`);
    const text = Object.values(look).join(' | ');
    assert.ok(!SKIN_WORDS.test(text), `${p.name}: skin-colour word in "${text.match(SKIN_WORDS)?.[0]}"`);
    assert.ok(!/#[0-9a-f]{3,6}/i.test(text), `${p.name}: raw hex in the look`);
    assert.ok(look.outfit.toLowerCase().includes(hexName(p.palette.clothing)), `${p.name} outfit names its clothing colour`);
    assert.ok(look.hair.toLowerCase().includes(hexName(p.palette.hair, 'hair')), `${p.name} hair names its hair colour`);
    assert.ok(look.accessories.toLowerCase().includes(hexName(p.palette.accent)), `${p.name} accessories name the accent`);
    assert.match(look.lighting, /light/i);
    assert.ok(!/(^|\s)an [^aeiou\s]/i.test(look.accessories) && !/(^|\s)a [aeiou]/i.test(look.accessories), `${p.name}: article agrees: ${look.accessories}`);
    assert.equal(look.age, String(ageFromBorn(p.born)));
  }
});

test('traits are stored on identity.traits and the canon persona is protected', async () => {
  const tamsin = CANON_PERSONAS[0];
  const c = personaToCast(tamsin);
  assert.deepEqual(c.components.identity.traits, tamsin.traits);
  assert.equal(c.components.identity.born, tamsin.born);
  assert.equal(c.components.identity.hook, tamsin.hook);
  assert.match(c.components.mind.intro, /Born 29 Jan 2007\. From Stromness, Orkney, Scotland\./);
  assert.match(c.components.mind.intro, /Hook: Counts waves in sevens/);
  assert.ok(validatePersona({ name: 'Bad Traits', traits: { rigor: 101 } }) !== null);
  assert.ok(validatePersona({ name: 'Bad Traits', traits: { rigor: 'high' } }) !== null);

  const r = await call('POST', '/api/cast/persona', adminTok, tamsin);
  assert.equal(r.status, 200);
  const e = await r.json();
  assert.deepEqual(e.components.identity.traits, tamsin.traits);
  assert.equal(e.components.identity.canon, true);
  assert.ok(e.components.look.outfit);

  // replace is refused without the override, even for admin; canonOverride lets the admin through
  const edit = { ...tamsin, replace: true, hook: 'A changed hook.' };
  const no = await call('POST', '/api/cast/persona', adminTok, edit);
  assert.equal(no.status, 403);
  assert.match((await no.json()).error, /canon/i);
  assert.equal(getEntity(e.id).components.identity.hook, tamsin.hook);
  const falsy = await call('POST', '/api/cast/persona', adminTok, { ...edit, canonOverride: 'true' });
  assert.equal(falsy.status, 403);
  const yes = await call('POST', '/api/cast/persona', adminTok, { ...edit, canonOverride: true });
  assert.equal(yes.status, 200);
  const after = getEntity(e.id);
  assert.equal(after.components.identity.hook, 'A changed hook.');
  assert.equal(after.components.identity.canon, true, 'still protected afterwards');
  // a plain persona is not canon, and replace stays as it was
  const plain = await (await call('POST', '/api/cast/persona', adminTok, { name: 'Plain Person', archetype: 'Builder' })).json();
  assert.ok(!plain.components.identity.canon);
  assert.equal((await call('POST', '/api/cast/persona', adminTok, { name: 'Plain Person', replace: true, voice: 'x' })).status, 200);
});

test('the examples route also carries the canon', async () => {
  const d = await (await call('GET', '/api/cast/persona/examples', readTok)).json();
  assert.equal(d.examples.length, 4);
  assert.equal(d.canon.length, 9);
});

async function person(name) {
  const r = await call('POST', '/api/cast/persona', adminTok, { name, archetype: 'Builder', born: '1 Jan 2000', hook: 'h', traits: { rigor: 50, empathy: 50, chaos: 50, taste: 50, speed: 50, skepticism: 50 } });
  assert.equal(r.status, 200);
  return r.json();
}
const profile = async id => (await call('GET', `/api/cast/${id}/mender-profile`, readTok)).json();

test('mender-profile: nothing built yet is a draft with null hashes marked pending, never invented', async () => {
  const e = await person('Mender Empty');
  const r = await call('GET', `/api/cast/${e.id}/mender-profile`, readTok);
  assert.equal(r.status, 200);
  const p = await r.json();
  assert.equal(p.component, 'mender-cast-profile-ref/1');
  assert.equal(p.status, 'draft');
  assert.equal(p.rig.template, 'humanoid-full-rigid-body');
  assert.equal(p.rig.boneCount, 22); assert.equal(p.rig.skinnedMeshes, 2); assert.equal(p.rig.speechShapes, 12); assert.equal(p.rig.blink, true);
  assert.equal(p.rig.approved, false);
  assert.equal(p.rig.sha256, null); assert.equal(p.rig.pending, true);
  assert.equal(p.faceGeometry.sha256, null); assert.equal(p.faceGeometry.pending, true);
  assert.equal(p.voice.sha256, null); assert.equal(p.voice.pcmSha256, null); assert.equal(p.voice.pending, true); assert.equal(p.voice.status, 'draft');
  assert.equal(p.portraits.length, 3);
  for (const q of p.portraits) { assert.equal(q.sha256, null); assert.equal(q.pending, true); assert.equal(q.present, false); }
  assert.equal(p.motion.sha256, null); assert.equal(p.motion.pending, true);
  assert.equal(p.mender.commit, null);
  // the profile's own revision hash is real: sha256 of the persona content it names
  assert.match(p.profile.revisionSha256, /^[0-9a-f]{64}$/);
  assert.equal((await call('GET', '/api/cast/person--nobody/mender-profile', readTok)).status, 404);
  assert.equal((await call('GET', `/api/cast/${e.id}/mender-profile`, null)).status, 401);
});

function wav(pcm) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

test('mender-profile: hashes recompute from the real files, and approved needs rig + voice + 3 poses', async () => {
  const e = await person('Mender Full');
  const dir = join(DATA_DIR, 'cast', e.id);
  mkdirSync(dir, { recursive: true });
  const rigBytes = Buffer.from('rigged-model-bytes-' + e.id), faceBytes = Buffer.from('face-bytes'), pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
  const voiceBytes = wav(pcm);
  const poseBytes = [0, 1, 2].map(i => Buffer.from('pose-' + i));
  writeFileSync(join(dir, 'rig.glb'), rigBytes);
  writeFileSync(join(dir, 'face.png'), faceBytes);
  writeFileSync(join(dir, 'voice.wav'), voiceBytes);
  poseBytes.forEach((b, i) => writeFileSync(join(dir, `pose-${i}.png`), b));
  const rel = f => `cast/${e.id}/${f}`;
  setComponent(e.id, 'body', { rig: { rigged: rel('rig.glb'), engine: 'x', bones: 22, ok: true }, poses: { sheet: null, views: [0, 1, 2].map(i => rel(`pose-${i}.png`)) } });
  setComponent(e.id, 'look', { faces: { kept: [rel('face.png')] } });
  // voice without a profile: not approved yet, but its file is real, so it is hashed
  setComponent(e.id, 'voice', { sample: rel('voice.wav'), ext: 'wav' });
  let p = await profile(e.id);
  assert.equal(p.rig.sha256, sha(rigBytes)); assert.equal(p.rig.pending, false); assert.equal(p.rig.approved, true);
  assert.equal(p.faceGeometry.sha256, sha(faceBytes));
  assert.equal(p.voice.sha256, sha(voiceBytes)); assert.equal(p.voice.pcmSha256, sha(pcm)); assert.equal(p.voice.status, 'draft');
  assert.deepEqual(p.portraits.map(q => q.sha256), poseBytes.map(sha));
  assert.deepEqual(p.portraits.map(q => q.angle), ['front', 'three-quarter', 'profile']);
  assert.ok(p.portraits.every(q => q.present === true && q.pending === false));
  assert.equal(p.status, 'draft', 'voice not approved');
  // approve the voice: a chosen profile
  setComponent(e.id, 'voice', { sample: rel('voice.wav'), ext: 'wav', profileId: 'voice-1', name: 'v' });
  p = await profile(e.id);
  assert.equal(p.voice.status, 'approved'); assert.equal(p.status, 'approved');
  // a pose file disappears from disk: 2 poses, so draft again and that hash is null + pending
  setComponent(e.id, 'body', { rig: { rigged: rel('rig.glb'), ok: true }, poses: { views: [rel('pose-0.png'), rel('pose-1.png'), rel('missing.png')] } });
  p = await profile(e.id);
  assert.equal(p.status, 'draft');
  assert.equal(p.portraits[2].sha256, null); assert.equal(p.portraits[2].pending, true); assert.equal(p.portraits[2].present, false);
  // a path that leaves the data folder is never read
  setComponent(e.id, 'body', { rig: { rigged: '../../package.json', ok: true }, poses: { views: [] } });
  p = await profile(e.id);
  assert.equal(p.rig.sha256, null); assert.equal(p.rig.pending, true);
});
