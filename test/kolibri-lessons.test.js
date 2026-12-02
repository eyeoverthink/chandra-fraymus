import test from 'node:test';
import assert from 'node:assert/strict';
import { kolibriConfig, kolibriLessons, lessonFacts, lessonSubstance, filmLesson, FACTS_MAX } from '../server/media/kolibri-lessons.js';

const CH = 'c9d7f950ab6b5a1199e3d6c10d7f0103', UNIT = 'b8f8f688f5a65f239430df92b52cbca0', LESSON = 'aaaa0000aaaa0000aaaa0000aaaa0001', THIN = 'aaaa0000aaaa0000aaaa0000aaaa0002';
const anc = (...ids) => ids.map(([id, title]) => ({ id, title }));
const root = [CH, 'Khan Academy (English - US curriculum)'], sci = ['s1'.padEnd(32, '0'), 'Science & Engineering'], bio = ['b1'.padEnd(32, '0'), 'Biology'];
const NODES = {
  [UNIT]: { id: UNIT, kind: 'topic', title: 'Photosynthesis', description: 'This unit is part of the Biology archive.', ancestors: anc(root, sci, bio) },
  [LESSON]: { id: LESSON, kind: 'topic', title: 'The light-dependent reactions', description: '', ancestors: anc(root, sci, bio, [UNIT, 'Photosynthesis']) },
  [THIN]: { id: THIN, kind: 'topic', title: 'Empty lesson', description: '', ancestors: anc(root, sci) },
  ['f1'.padEnd(32, '0')]: { id: 'f1'.padEnd(32, '0'), kind: 'video', title: 'x', ancestors: [] },
};
const KIDS = {
  [UNIT]: [{ id: LESSON, kind: 'topic', title: 'The light-dependent reactions', description: '' }],
  [LESSON]: [
    { kind: 'video', title: 'Conceptual overview', description: 'During the light-dependent reactions, light energy excites electrons, which move through molecules in the thylakoid membrane of chloroplasts.' },
    { kind: 'video', title: 'Actors', description: 'More detailed description of the molecular actors in the light dependent reactions, including photosystem II and photosystem I.' },
    { kind: 'exercise', title: 'Understand: light reactions', description: 'Check your understanding of light reactions in this set of free practice questions.' },
  ],
  [THIN]: [{ kind: 'video', title: 'Intro', description: 'Short.' }],
};

function fakeKolibri() {
  const seen = [];
  const fetchImpl = async url => {
    const u = new URL(url); seen.push(u.pathname + u.search);
    const json = b => ({ ok: true, status: 200, text: async () => JSON.stringify(b) });
    if (u.pathname === '/api/content/channel/') return json([{ id: CH, name: root[1], description: 'videos and exercises', version: 52 }]);
    if (u.pathname === '/api/content/contentnode_search/') return json({ results: [
      { ...NODES[UNIT] },
      { id: 'v9'.padEnd(32, '0'), kind: 'video', title: 'Light reactions video', parent: LESSON, ancestors: NODES[LESSON].ancestors.concat({ id: LESSON, title: 'The light-dependent reactions' }) },
    ] });
    const m = u.pathname.match(/^\/api\/content\/contentnode\/([0-9a-f]{32})\/$/);
    if (m) return NODES[m[1]] ? json(NODES[m[1]]) : { ok: false, status: 404, text: async () => 'not found' };
    if (u.pathname === '/api/content/contentnode/') return json({ results: KIDS[u.searchParams.get('parent')] || [], more: null });
    return { ok: false, status: 404, text: async () => 'no' };
  };
  return { lib: kolibriLessons({ ready: true, problems: [], base: 'http://kolibri.test:8310', host: '100.64.0.9' }, { fetchImpl, resolve: async () => [] }), seen };
}

test('config refuses public addresses and odd URLs, accepts a tailnet name', () => {
  assert.equal(kolibriConfig({}).ready, false);
  assert.equal(kolibriConfig({ KOLIBRI_URL: 'http://8.8.8.8:8310' }).ready, false);
  assert.equal(kolibriConfig({ KOLIBRI_URL: 'http://u:p@fraymus-home:8310' }).ready, false);
  assert.deepEqual(kolibriConfig({ KOLIBRI_URL: 'http://fraymus-home:8310/' }).base, 'http://fraymus-home:8310');
});

test('search returns lessons: topic hits, then the lesson a video belongs to; every node request asks for the whole outline', async () => {
  const { lib, seen } = fakeKolibri();
  const got = await lib.search('photosynthesis light');
  assert.deepEqual(got.map(l => l.id), [LESSON, UNIT], 'the lesson whose title names the subject, deeper, leads');
  assert.deepEqual(got[0].path, ['Khan Academy (English - US curriculum)', 'Science & Engineering', 'Biology', 'Photosynthesis']);
  assert.ok(seen.filter(p => p.startsWith('/api/content/contentnode')).every(p => p.includes('no_available_filtering=true')));
});

test('a lesson keeps the teaching text and drops practice-set boilerplate; a unit is read one level deeper', async () => {
  const { lib } = fakeKolibri();
  const l = await lib.lesson(LESSON);
  assert.equal(l.items.length, 2, 'the practice set is skipped');
  const facts = lessonFacts(l);
  assert.match(facts, /thylakoid membrane/);
  assert.doesNotMatch(facts, /practice questions/);
  assert.match(facts, /^Lesson: The light-dependent reactions \(Science & Engineering › Biology › Photosynthesis\)\./);
  const u = await lib.lesson(UNIT);
  assert.equal(u.parts.length, 1);
  assert.match(lessonFacts(u), /photosystem II/);
  assert.ok(lessonFacts({ title: 't', items: Array.from({ length: 40 }, (_, i) => ({ title: `i${i}`, description: 'x'.repeat(500) })) }).length <= FACTS_MAX);
  await assert.rejects(lib.lesson('not-an-id'), /32 hex/);
  await assert.rejects(lib.lesson('f1'.padEnd(32, '0')), /not a lesson/);
});

test('filming hands Make the lesson text as the only facts, in a vector look; a thin lesson is refused', async () => {
  const { lib } = fakeKolibri();
  let sent = null;
  const create = async a => { sent = a; return { accepted: true, id: 'make-x', status: 'queued' }; };
  const r = await filmLesson(LESSON, { seconds: 500, look: 'stick' }, { library: lib, create });
  assert.equal(r.accepted, true);
  assert.equal(sent.style, 'stick');
  assert.equal(sent.seconds, 120, 'length clamped');
  assert.match(sent.request, /stick figure explainer that teaches The light-dependent reactions/);
  assert.match(sent.facts.text, /thylakoid/);
  assert.match(sent.facts.source, /^Kolibri: Khan Academy .* › The light-dependent reactions$/);
  const thin = await filmLesson(THIN, {}, { library: lib, create: async () => assert.fail('must not start') });
  assert.equal(thin.accepted, false);
  assert.equal(thin.reason, 'lesson_too_thin');
  assert.ok(lessonSubstance(await lib.lesson(THIN)) < 160);
});
