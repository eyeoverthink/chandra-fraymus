// Persona Forge in the Cast: the mapping, Vaughn's prompt, the Modelfile, and the two routes.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { db } from '../server/db.js';
import { migrateWorkspaces } from '../server/db-migrate.js';
migrateWorkspaces(db);
import { createToken, requireScopedApiAuth, apiScopeFor } from '../server/mcp/auth.js';
import { getEntity } from '../server/cast/store.js';
import { installCastRoutes } from '../server/cast/routes.js';
import { personaToCast, personaPrompt, modelfileFor, castToPersona, ARCHETYPES, EXAMPLE_PERSONAS, validatePersona } from '../server/cast/persona.js';

const ines = EXAMPLE_PERSONAS[0];

test('9 archetypes and the 4 example combos are carried over', () => {
  assert.deepEqual(ARCHETYPES, ['Architect', 'Taste-Maker', 'Friction-Hunter', 'Forecaster', 'Red-Teamer', 'Orator', 'Listener', 'Builder', 'Dreamer']);
  assert.deepEqual(EXAMPLE_PERSONAS.map(p => p.name), ['Ines Halden', 'Olu Adeyemi', 'Sana Mir', 'Ravi Chen']);
  assert.ok(EXAMPLE_PERSONAS.every(p => ARCHETYPES.includes(p.archetype)));
});

test('personaPrompt is the Persona Forge text, word for word', () => {
  const p = { name: 'Ezra', genius: 'Silicon', born: '11 Jan 2007', from: 'Portland', voice: 'zero-bloat', hook: 'Decapped a chip.', secret: 'One toggle.', contradiction: 'Preaches zero bloat', leak: 'touching glass' };
  assert.equal(personaPrompt(p),
    'You are Ezra. You have only ever been this person. You know nothing except what you were created to be, plus whatever you learn afterward.\n\n' +
    'Your mind is Silicon. Born 11 Jan 2007. From Portland.\nVoice: zero-bloat.\nHook: Decapped a chip.\nSecret: keep unless a true trigger is met. One toggle.\n' +
    'Contradiction: Preaches zero bloat.\nLeak: touching glass. Let it surface under pressure, never as a label.\n' +
    'Self-judgment: Notice when your words drift from your lived history. Name the drift, keep what is true, and return to the person you have been.\n' +
    'Treat memories as lived. Do not explain the system. Answer in your own voice.');
});

test('personaPrompt works from a form persona (origin, age)', () => {
  const t = personaPrompt({ ...ines, age: '34' });
  assert.match(t, /^You are Ines Halden\./);
  assert.match(t, /From Reykjavík → Glasgow\./);
  assert.match(t, /Born 34 years ago\./);
  assert.match(t, /Voice: short sentences, long pauses, measured\./);
});

test('personaToCast fills identity, voice.instruct and mind.intro with the Cast field names', () => {
  const c = personaToCast({ ...ines, age: '34' });
  assert.equal(c.name, 'Ines Halden');
  const id = c.components.identity;
  assert.equal(id.name, 'Ines Halden');
  assert.equal(id.age, '34');
  assert.equal(id.profession, 'Architect');
  assert.deepEqual(id.skills, ['Quiet interfaces', 'constraint systems']);
  assert.match(id.history, /^Reykjavík → Glasgow\. /);
  assert.equal(id.temperament, ines.contradiction);
  assert.deepEqual(id.interests, [ines.secret, ines.leak]);
  assert.ok(id.presentation.includes('Ines Halden') && id.presentation.length < 600);
  assert.equal(c.components.voice.instruct, ines.voice);
  assert.equal(c.components.mind.intro, personaPrompt({ ...ines, age: '34' }));
});

test('castToPersona reverses personaToCast', () => {
  const p = { ...ines, age: '34' };
  const back = castToPersona({ name: p.name, components: personaToCast(p).components });
  assert.deepEqual(back, p);
});

test('castToPersona is best effort on a plain cast person', () => {
  const b = castToPersona({ name: 'Ailsa', components: { identity: { profession: 'Context weaver', skills: ['a', 'b'], history: 'Born by the sea. Moved.', age: '34', temperament: 'Calm', interests: ['Reading'] } } });
  assert.equal(b.name, 'Ailsa'); assert.equal(b.archetype, 'Context weaver'); assert.equal(b.genius, 'a / b');
  assert.equal(b.contradiction, 'Calm'); assert.equal(b.secret, 'Reading'); assert.equal(b.leak, ''); assert.equal(b.voice, '');
});

test('modelfileFor: base, parameters, SYSTEM from mind.intro, triple quotes escaped', () => {
  const e = { name: 'Ines', components: { mind: { intro: 'You are Ines. She said """hi""" once.' }, identity: {} } };
  const m = modelfileFor(e);
  assert.ok(m.startsWith('FROM qwen3:14b\n'));
  assert.match(m, /PARAMETER temperature 0\.7\n/);
  assert.match(m, /PARAMETER num_ctx 4096\n/);
  assert.match(m, /SYSTEM """You are Ines\. She said \\"\\"\\"hi\\"\\"\\" once\."""/);
  assert.equal(m.split('"""').length, 3, 'only the opening and closing triple quotes remain');
  assert.ok(modelfileFor(e, { base: 'llama3.1:8b' }).startsWith('FROM llama3.1:8b\n'));
});

test('modelfileFor builds the prompt from the identity when there is no mind.intro', () => {
  const m = modelfileFor({ name: 'Ines Halden', components: personaToCast(ines).components.identity ? { identity: personaToCast(ines).components.identity } : {} });
  assert.match(m, /SYSTEM """You are Ines Halden\./);
  assert.match(m, /Voice: /);
});

test('validatePersona: name 2-80, every field a string up to 600', () => {
  assert.equal(validatePersona(ines), null);
  assert.match(validatePersona({ ...ines, name: '' }), /name/);
  assert.match(validatePersona({ ...ines, name: 'A' }), /name/);
  assert.match(validatePersona({ ...ines, name: 'x'.repeat(81) }), /name/);
  assert.match(validatePersona({ ...ines, genius: 'x'.repeat(601) }), /genius/);
  assert.match(validatePersona({ ...ines, voice: 5 }), /voice/);
  assert.match(validatePersona(null), /object/);
  assert.equal(validatePersona({ name: 'Just Name' }), null);
});

test('POST /api/cast/persona needs admin; GET modelfile needs read', () => {
  assert.equal(apiScopeFor('POST', '/api/cast/persona'), 'admin');
  assert.equal(apiScopeFor('POST', '/api/cast/persona/'), 'admin');
  assert.equal(apiScopeFor('GET', '/api/cast/person--x/modelfile'), 'read');
});

process.env.CHANDRA_REQUIRE_API_AUTH = '1';
const app = express();
app.use(express.json());
app.use('/api', requireScopedApiAuth());
installCastRoutes(app, { agents: [] });
app.use((e, _req, res, _next) => res.status(500).json({ error: e.message }));
const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const base = `http://127.0.0.1:${srv.address().port}`;
const NAME = 'cast-persona-test';
const readTok = createToken('persona-user', NAME, ['read']);
const runTok = createToken('persona-user', NAME, ['run']);
const adminTok = createToken('persona-user', NAME, ['admin']);
after(() => { db.prepare('DELETE FROM access_tokens WHERE name = ?').run(NAME); delete process.env.CHANDRA_REQUIRE_API_AUTH; srv.closeAllConnections?.(); srv.close(); });
const call = (method, path, tok, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok.token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });

test('POST persona: read and run tokens are refused, admin creates a named person', async () => {
  assert.equal((await call('POST', '/api/cast/persona', readTok, ines)).status, 403);
  assert.equal((await call('POST', '/api/cast/persona', runTok, ines)).status, 403);
  const r = await call('POST', '/api/cast/persona', adminTok, ines);
  assert.equal(r.status, 200);
  const e = await r.json();
  assert.equal(e.kind, 'person'); assert.equal(e.status, 'named'); assert.equal(e.name, 'Ines Halden');
  assert.equal(e.components.voice.instruct, ines.voice);
  assert.ok(e.components.mind.intro.startsWith('You are Ines Halden.'));
  assert.equal(e.components.identity.profession, 'Architect');
  // it is in the list as named, and in the store
  const list = await (await call('GET', '/api/cast', readTok)).json();
  const found = list.entities.find(x => x.id === e.id);
  assert.equal(found.status, 'named'); assert.equal(found.components.voice.instruct, ines.voice);
  assert.equal(getEntity(e.id).status, 'named');
});

test('POST persona: validation errors are 400, a repeated name is 409', async () => {
  assert.equal((await call('POST', '/api/cast/persona', adminTok, { ...EXAMPLE_PERSONAS[1], name: 'O' })).status, 400);
  assert.equal((await call('POST', '/api/cast/persona', adminTok, { ...EXAMPLE_PERSONAS[1], leak: 'x'.repeat(601) })).status, 400);
  assert.equal((await call('POST', '/api/cast/persona', adminTok, { ...EXAMPLE_PERSONAS[1], voice: ['a'] })).status, 400);
  assert.equal((await call('POST', '/api/cast/persona', adminTok, EXAMPLE_PERSONAS[1])).status, 200);
  const dup = await call('POST', '/api/cast/persona', adminTok, { ...EXAMPLE_PERSONAS[1], name: '  olu  adeyemi ' });
  assert.equal(dup.status, 409);
  assert.equal((await call('POST', '/api/cast/persona', adminTok, ines)).status, 409);
});

test('GET modelfile: text/plain attachment, 404 for nobody, read token is enough', async () => {
  const list = await (await call('GET', '/api/cast', readTok)).json();
  const e = list.entities.find(x => x.name === 'Ines Halden');
  const r = await call('GET', `/api/cast/${e.id}/modelfile`, readTok);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^text\/plain/);
  assert.equal(r.headers.get('content-disposition'), 'attachment; filename="Modelfile-ines-halden"');
  const body = await r.text();
  assert.ok(body.startsWith('FROM qwen3:14b\n'));
  assert.ok(body.includes('SYSTEM """You are Ines Halden.'));
  assert.equal((await call('GET', '/api/cast/person--nobody/modelfile', readTok)).status, 404);
  assert.equal((await call('GET', `/api/cast/${e.id}/modelfile`, null)).status, 401);
});

test('GET persona/examples gives the dropdown and the random button their data', async () => {
  const d = await (await call('GET', '/api/cast/persona/examples', readTok)).json();
  assert.deepEqual(d.archetypes, ARCHETYPES);
  assert.equal(d.examples.length, 4);
});

// 2026-12-09: a persona with no look stopped the builder at look_entry ("answer these first: age, woman/man, hair,
// outfit"). Personas now carry a look, and an unbuilt persona can be updated in place with replace: true.
test('the four examples carry a designed look, and personaToCast passes it to the Cast', () => {
  for (const p of EXAMPLE_PERSONAS) {
    const c = personaToCast(p);
    for (const k of ['presentation', 'age', 'hair', 'outfit', 'face']) assert.ok(c.components.look?.[k], `${p.name} look.${k}`);
  }
  assert.equal(validatePersona({ name: 'Look Bad', look: { hat: 'x' } }) !== null, true);
  assert.equal(validatePersona({ name: 'Look Long', look: { hair: 'x'.repeat(301) } }) !== null, true);
  assert.equal(personaToCast({ name: 'No Look' }).components.look, undefined);
});

test('replace: true adds a look to an unbuilt persona; without it the name is still taken', async () => {
  const base = { name: 'Look Tester', archetype: 'Builder', voice: 'plain' };
  const a = await (await call('POST', '/api/cast/persona', adminTok, base)).json();
  assert.equal(a.components.look, undefined);
  assert.equal((await call('POST', '/api/cast/persona', adminTok, { ...base, look: { presentation: 'Woman', hair: 'red' } })).status, 409);
  const r = await call('POST', '/api/cast/persona', adminTok, { ...base, replace: true, look: { presentation: 'Woman', age: '40', hair: 'Red, short', outfit: 'Blue overalls' } });
  assert.equal(r.status, 200);
  const e = await r.json();
  assert.equal(e.id, a.id);
  assert.equal(e.status, 'named');
  assert.equal(e.components.look.hair, 'Red, short');
});
