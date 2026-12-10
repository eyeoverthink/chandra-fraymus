// Content engine A + C (2026-12-10): voice note → word-timed transcript → grounded hooks → a week of drafts in the
// outbox. Scratch data folder, stand-in model and stand-in hearing: no model call, no Python, no network.
// The rules under test: a draft that states anything the voice note did not say is never saved; nothing is posted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';

process.env.CHANDRA_DATA_DIR ||= mkdtempSync(join(tmpdir(), 'chandra-ce-'));
const G = await import('../server/content-engine/grounding.js');
const { weekDays, planSlots, DAY_SLOTS } = await import('../server/content-engine/week-plan.js');
const { transcribeVoiceNote, typedTranscript, textOf } = await import('../server/content-engine/intake.js');
const { createContentEngine, pickHooks, hookProblems, isCloudModel, readVoice } = await import('../server/content-engine/engine.js');
const { installContentEngineRoutes } = await import('../server/content-engine/routes.js');
const { vocalWordTimes } = await import('../server/media/word-times.js');
const { createOutbox } = await import('../server/distribution/scheduler.js');
const { db } = await import('../server/db.js');

const SCRATCH = mkdtempSync(join(tmpdir(), 'chandra-ce-files-'));
const NOTE = join(SCRATCH, 'note.wav'); writeFileSync(NOTE, Buffer.alloc(64));

const SENTENCES = [
  'I record one voice note every Monday and it takes five minutes',
  'Forty posts a week come out of that one note',
  'Chandra checks every number against what I actually said',
  'If a draft invents a claim it never reaches my outbox',
  'I still post everything myself from my own window',
  'Morgan uses paid tools for this but mine run on my own machine',
  'The hooks come from my exact words not from a template',
  'A short video uses my real voice with captions on every word',
  'Five drafts are ready for me at nine every morning',
  'Nothing goes out until I read it and say yes',
  'The whole week costs me ten minutes of review',
];
const TRANSCRIPT = SENTENCES.join('. ') + '.';
// word times: 0.4 s a word, a 0.8 s pause between sentences
const WORDS = (() => { let t = 0; const out = []; for (const s of SENTENCES) { for (const w of s.split(' ')) { out.push({ word: w, start: +t.toFixed(2), end: +(t + 0.35).toFixed(2) }); t += 0.4; } t += 0.8; } return out; })();

// ---------- grounding ----------
test('numbers are read in digits and in words, with $, k, %, commas', () => {
  assert.deepEqual(G.digitNumbers('$10k, 1,500 people, 2.5M views, 40% and 3x').map(n => n.value), [10000, 1500, 2500000, 40, 3]);
  assert.deepEqual(G.digitNumbers('Web3 #2026 v1.2').map(n => n.value), []);
  assert.deepEqual(G.wordNumbers('forty posts, five hundred people, ten thousand views and twenty two days').map(n => n.value), [40, 500, 10000, 22]);
});

test('the gate passes what the note said and names each invented token', () => {
  const facts = G.transcriptFacts(TRANSCRIPT);
  assert.equal(G.groundText('40 posts a week from 5 minutes. Chandra checks it.', facts).ok, true, 'digits match the spoken words');
  const r = G.groundText('I made $20K with Stripe. "Growth is easy for anyone" — read www.example.com', facts);
  assert.equal(r.ok, false);
  const kinds = Object.fromEntries(r.issues.map(i => [i.kind, i.value]));
  assert.equal(kinds.number, '$20K');
  assert.equal(kinds.name, 'Stripe');
  assert.equal(kinds.quote, 'Growth is easy for anyone');
  assert.equal(kinds.link, 'www.example.com');
});

test('a capital at the start of a sentence, a platform, a day or a hashtag is not a name', () => {
  const facts = G.transcriptFacts(TRANSCRIPT);
  assert.equal(G.groundText('Every Monday on LinkedIn I share it. Nothing goes out. #ContentEngine #Growth', facts).ok, true);
  assert.equal(G.groundText('One idea. one voice note.', facts).ok, true, '"one" alone is a word, not a claim');
  assert.equal(G.groundText('I hired Priya to edit.', facts).issues[0].value, 'Priya');
});

test('a quote is located in the word times: exact, partial, or not at all', () => {
  const a = G.locateQuote(WORDS, 'Forty posts a week come out of that one note');
  assert.equal(a.matched, 'exact');
  assert.equal(a.start, WORDS.find(w => w.word === 'Forty').start);
  const p = G.locateQuote(WORDS, 'every number against what I actually heard yesterday');
  assert.equal(p.matched, 'partial');
  assert.equal(G.locateQuote(WORDS, 'completely different words here'), null);
});

// ---------- week plan ----------
test('the week is 5 weekdays from the start date, 8 slots a day, 40 in all', () => {
  const days = weekDays('2026-12-11');   // a Friday
  assert.deepEqual(days.map(d => d.weekday), ['Fri', 'Mon', 'Tue', 'Wed', 'Thu']);
  assert.equal(new Date(days[0].readyAt).getHours(), 9);
  assert.throws(() => weekDays('2026-02-30'), /not a real date/);
  assert.throws(() => weekDays('12/11/2026'), /YYYY-MM-DD/);
  const hooks = Array.from({ length: 10 }, (_, i) => ({ id: `h${i}`, text: `hook ${i}` }));
  const slots = planSlots(hooks, days);
  assert.equal(slots.length, 40);
  assert.equal(DAY_SLOTS.length, 8);
  assert.equal(slots.filter(s => s.dayIndex === 2 && s.second)[0].hook.id, 'h7', 'second X post uses hook 5+d');
  assert.equal(planSlots(hooks.slice(0, 5), days).filter(s => s.second)[0].hook.id, 'h0', 'with 5 hooks it reuses the day hook');
  assert.throws(() => planSlots(hooks.slice(0, 4), days), /need 5 grounded hooks/);
});

// ---------- A: hearing ----------
test('A: word times first; the segment cascade only when they fail, and the result says so', async () => {
  const segs = [{ start: 0, end: 2, text: 'Hello there', words: [{ word: 'Hello', start: 0, end: 0.5 }, { word: 'there', start: 0.6, end: 1 }] }];
  const w = await transcribeVoiceNote(NOTE, { wordTimes: async () => ({ ok: true, segments: segs, model: 'whisper-test' }) });
  assert.equal(w.timing, 'word'); assert.equal(w.transcript, 'Hello there'); assert.equal(w.words.length, 2);
  const s = await transcribeVoiceNote(NOTE, { wordTimes: async () => ({ ok: false, reason: 'no Python' }), stt: async () => ({ transcript: 'Hello there', engine: 'sapi', segments: [{ text: 'Hello there' }] }) });
  assert.equal(s.timing, 'segment'); assert.match(s.note, /no Python/); assert.equal(s.words.length, 0);
  const none = await transcribeVoiceNote(NOTE, { wordTimes: async () => ({ ok: false, reason: 'no Python' }), stt: async () => ({ transcript: '' }) });
  assert.equal(none.ok, false); assert.match(none.reason, /no words heard/);
  assert.equal((await transcribeVoiceNote(join(SCRATCH, 'missing.wav'))).ok, false);
  assert.equal(textOf([{ text: 'a ,' }, { text: 'b .' }]), 'a, b.');
  assert.equal(typedTranscript('too short').ok, false);
});

test('A: word-times.js names the voice note, not a vocal stem, in its reasons', async () => {
  const r = await vocalWordTimes(NOTE, { run: async () => [], heardOn: 'voice note' });
  assert.match(r.reason, /voice note/);
  const ok = await vocalWordTimes(NOTE, { run: async () => [{ word: 'Hi', start: 0, end: 0.4 }], heardOn: 'voice note' });
  assert.equal(ok.heardOn, 'voice note');
  assert.equal((await vocalWordTimes(join(SCRATCH, 'nope.wav'))).reason, 'the vocal stem is not on disk', 'lyric videos keep their wording');
});

// ---------- C: hooks ----------
test('C: a hook needs its quote word for word, at most 15 words, and nothing invented', () => {
  const facts = G.transcriptFacts(TRANSCRIPT);
  assert.deepEqual(hookProblems({ hook: 'Forty posts from one note', quote: SENTENCES[1] }, facts), []);
  assert.match(hookProblems({ hook: 'Forty posts', quote: 'forty posts a week from my podcast' }, facts)[0], /not word for word/);
  assert.match(hookProblems({ hook: 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen', quote: SENTENCES[0] }, facts)[0], /16 words/);
  assert.ok(hookProblems({ hook: 'I made $20K from one note', quote: SENTENCES[1] }, facts).some(p => /\$20K/.test(p)));
  const { kept } = pickHooks({ hooks: [{ hook: 'Forty posts from one note', quote: SENTENCES[1] }, { hook: 'Forty posts from one note', quote: SENTENCES[1] }] }, facts, WORDS);
  assert.equal(kept.length, 1, 'duplicates dropped');
  assert.equal(kept[0].match, 'exact');
  assert.ok(kept[0].start > 0 && kept[0].end > kept[0].start);
});

// ---------- C: the whole run ----------
/** A stand-in model. `bad` maps "day:slot" → text the day call returns; a rewrite of a draft holding a `stuck` marker
 *  word stays bad;
 *  `skip` slots are missing from the day reply. Counts every call. */
function standIn({ bad = {}, stuck = new Set(), skip = new Set(), hookRounds = null } = {}) {
  const calls = { hooks: 0, day: 0, rewrite: 0 };
  let dayN = -1;
  const hooks = SENTENCES.slice(0, 10).map(s => ({ hook: s.split(' ').slice(0, 8).join(' '), quote: s }));
  const chat = async (messages) => {
    const sys = messages[0].content, user = messages[1].content;
    if (sys.startsWith('You find hooks')) {
      calls.hooks++;
      const list = hookRounds ? hookRounds[calls.hooks - 1] : [...hooks, { hook: 'I made $20K in a day', quote: SENTENCES[1] }];
      return { text: JSON.stringify({ hooks: list }), model: 'stand-in:8b' };
    }
    if (sys.startsWith('You write ONE draft')) {
      calls.rewrite++;
      const isStuck = [...stuck].some(marker => user.includes(marker));
      return { text: JSON.stringify({ title: '', text: isStuck ? 'Still built with Stripe stuckmarker' : 'Forty posts a week come out of that one note.', hashtags: ['voice'] }), model: 'stand-in:8b' };
    }
    calls.day++; dayN++;
    const slots = [...user.matchAll(/^(\d+)\. ([^—]+) —/gm)].map(m => Number(m[1]));
    const drafts = slots.filter(n => !skip.has(`${dayN}:${n}`)).map(n => ({
      slot: n, title: 'Forty posts a week', text: bad[`${dayN}:${n}`] || `${SENTENCES[(dayN + n) % 11]}.`, hashtags: ['voice', 'notes'],
    }));
    return { text: JSON.stringify({ drafts }), model: 'stand-in:8b' };
  };
  return { chat, calls };
}

const runEngine = async ({ model, transcript = TRANSCRIPT, hear, attachment } = {}) => {
  const engine = createContentEngine({
    db, outbox: createOutbox({ db }), chat: model.chat, dataDir: SCRATCH,
    hear: hear || (async () => ({ ok: true, transcript, timing: 'word', segments: [], words: WORDS, engine: 'whisper-test' })),
    getAttachment: id => (id === 'att_note' ? { id, kind: 'audio', path: NOTE } : id === 'att_pic' ? { id, kind: 'image', path: NOTE } : null),
  });
  const job = engine.start(attachment ? { attachmentId: attachment, startDate: '2026-12-14' } : { transcript, startDate: '2026-12-14' });
  await engine.idle();
  return { engine, job: engine.getJob(job.id) };
};

test('C: a voice note becomes 40 slots; invented claims are rewritten once, and a draft that stays invented is not saved', async () => {
  const model = standIn({
    bad: { '0:4': 'I made $20K last month with this.', '1:8': 'Built with Stripe stuckmarker' },
    stuck: new Set(['stuckmarker']), skip: new Set(['2:2']),
  });
  const { engine, job } = await runEngine({ model, attachment: 'att_note' });
  assert.equal(job.status, 'done', job.error || '');
  assert.equal(job.source, 'voice note'); assert.equal(job.timing, 'word');
  assert.equal(job.hooks, 10, 'the invented-number hook was refused, ten kept');
  assert.equal(job.drafts, 39, '40 slots, one never grounded');
  assert.equal(job.failed.length, 1);
  assert.deepEqual([job.failed[0].day, job.failed[0].slot, job.failed[0].platform], ['2026-12-15', 8, 'threads']);
  assert.equal(job.failed[0].issues[0].value, 'Stripe');
  assert.equal(model.calls.day, 5, 'one model call per day');
  assert.equal(model.calls.rewrite, 3, 'the $20K draft, the Stripe draft and the missing slot');
  assert.match(job.voice, /^none/);
  assert.equal(job.model, 'stand-in:8b');

  const rows = db.prepare(`SELECT * FROM distribution_runs WHERE creation_run_id = ?`).all(job.id);
  assert.equal(rows.length, 39);
  assert.ok(rows.every(r => r.status === 'draft' && r.mode === 'engine'), 'every row is a draft, none posted');
  assert.ok(rows.every(r => !/\$20K|Stripe/.test(r.draft_text)), 'no invented token reached the outbox');
  const meta = rows.map(r => JSON.parse(r.optimized_content));
  assert.deepEqual([...new Set(meta.map(m => m.day))], ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18']);
  const short = meta.find(m => m.kind === 'short');
  assert.ok(short.clip && short.clip.end > short.clip.start, 'a short keeps where its words are in the voice note');
  const counts = rows.reduce((m, r) => (m[r.platform] = (m[r.platform] || 0) + 1, m), {});
  assert.deepEqual(counts, { tiktok: 5, instagram: 10, youtube: 5, linkedin: 5, x: 10, threads: 4 });

  const hooks = engine.hooksOf(job.id);
  assert.equal(hooks.length, 10);
  assert.ok(hooks.every(h => h.quote_match === 'exact'));
  const csv = engine.hooksCsv(job.id).trim().split('\r\n');
  assert.equal(csv.length, 11);
  assert.equal(csv[0], 'job_id,index,hook,quote,quote_start_s,quote_end_s,quote_match,days,created_at');
});

test('C: too few grounded hooks after the retry fails the job and saves nothing', async () => {
  const one = [{ hook: 'Forty posts from one note', quote: SENTENCES[1] }];
  const model = standIn({ hookRounds: [one, [{ hook: 'Invented $1M', quote: 'not in the note at all' }]] });
  const { job } = await runEngine({ model });
  assert.equal(job.status, 'failed');
  assert.match(job.error, /only 1 hooks passed/);
  assert.equal(model.calls.hooks, 2, 'one retry, told why');
  assert.equal(model.calls.day, 0);
  assert.equal(db.prepare(`SELECT COUNT(*) n FROM distribution_runs WHERE creation_run_id = ?`).get(job.id).n, 0);
});

test('C: a voice note nobody could hear fails with the reason; nothing is invented in its place', async () => {
  const model = standIn();
  const { job } = await runEngine({ model, attachment: 'att_note', hear: async () => ({ ok: false, reason: 'no words heard: no Python' }) });
  assert.equal(job.status, 'failed'); assert.match(job.error, /no words heard/);
  assert.equal(model.calls.hooks, 0);
});

test('C: voice.md is used and its version recorded; cloud model tags are refused', () => {
  mkdirSync(join(SCRATCH, 'memory'), { recursive: true });
  writeFileSync(join(SCRATCH, 'memory', 'voice.md'), '# Voice\nShort sentences. No hype.');
  assert.match(readVoice(join(SCRATCH, 'memory', 'voice.md')).ref, /^voice\.md sha256:[0-9a-f]{16} \(\d+ chars\)$/);
  assert.match(readVoice(join(SCRATCH, 'nope.md')).ref, /^none/);
  assert.equal(isCloudModel('gpt-oss:120b-cloud'), true);
  assert.equal(isCloudModel('kimi:cloud'), true);
  assert.equal(isCloudModel('fraynix-dreamer-ultimate:8b'), false);
});

test('C: start refuses bad input before anything is queued', () => {
  const engine = createContentEngine({ db, outbox: createOutbox({ db }), chat: standIn().chat, dataDir: SCRATCH,
    getAttachment: id => (id === 'att_pic' ? { id, kind: 'image', path: NOTE } : null) });
  assert.throws(() => engine.start({}), e => e.status === 400);
  assert.throws(() => engine.start({ attachmentId: 'att_none' }), e => e.status === 404);
  assert.throws(() => engine.start({ attachmentId: 'att_pic' }), e => e.status === 415);
  assert.throws(() => engine.start({ transcript: 'short' }), e => e.status === 400);
  assert.throws(() => engine.start({ transcript: TRANSCRIPT, startDate: '2026-13-01' }), e => e.status === 400);
});

// ---------- routes ----------
test('routes: run → 202 and a job; the job, its hooks and hooks.csv can be read; bad input is a 4xx', async () => {
  const model = standIn();
  const engine = createContentEngine({ db, outbox: createOutbox({ db }), chat: model.chat, dataDir: SCRATCH, getAttachment: () => null });
  const app = express(); app.use(express.json());
  installContentEngineRoutes(app, { engine });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const post = body => fetch(`${base}/api/content-engine/run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await post({})).status, 400);
    assert.equal((await post({ transcript: 42 })).status, 400);
    assert.equal((await post({ attachmentId: 'att_x' })).status, 404);
    const r = await post({ transcript: TRANSCRIPT, startDate: '2026-12-14' });
    assert.equal(r.status, 202);
    const { job, note } = await r.json();
    assert.match(note, /nothing is posted/);
    await engine.idle();
    const got = await (await fetch(`${base}/api/content-engine/jobs/${job.id}`)).json();
    assert.equal(got.job.status, 'done'); assert.equal(got.hooks.length, 10); assert.equal(got.job.drafts, 40);
    const csv = await fetch(`${base}/api/content-engine/hooks.csv?job=${job.id}`);
    assert.match(csv.headers.get('content-type'), /text\/csv/);
    assert.equal((await csv.text()).trim().split('\r\n').length, 11);
    assert.equal((await fetch(`${base}/api/content-engine/jobs/ce_nope`)).status, 404);
    assert.equal((await fetch(`${base}/api/content-engine/hooks.csv?job=ce_nope`)).status, 404);
    assert.ok((await (await fetch(`${base}/api/content-engine/jobs`)).json()).jobs.length >= 1);
  } finally { await new Promise(r => server.close(r)); }
});
