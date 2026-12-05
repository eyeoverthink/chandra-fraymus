import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import Database from 'better-sqlite3';
import { DATA_DIR, REAL_DATA_DIR } from '../server/config.js';
import { createFraymusOs, installFraymusOsRoutes } from '../server/fraymus-os/index.js';
import { BOUND_MAX_CHARS, boundResult } from '../server/fleet/harness.js';
import { createAttachmentStore, createAttachmentTools, chunkText, attachmentType, cleanName, pdfTextWithOcr } from '../server/fraymus-os/attachments.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
// a 1×1 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function scratchDir(name) {
  assert.notEqual(DATA_DIR, REAL_DATA_DIR, 'tests must not write into the real data folder');
  const dir = join(DATA_DIR, `attachments-${name}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function harness(t, fleet) {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT, error TEXT, steps INTEGER);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, role TEXT, name TEXT, content TEXT, tool_calls TEXT);
    CREATE TABLE approvals (id TEXT PRIMARY KEY, run_id TEXT, tool TEXT, args TEXT, status TEXT, created_at INTEGER);`);
  const dataDir = scratchDir('route');
  const app = express();
  app.use(express.json());
  const os = createFraymusOs({ db, dataDir, audioDir: dataDir, ollamaUrl: 'http://127.0.0.1:11434', voiceStudioUrl: '', allowPublicCloud: false,
    listAgents: () => [], piperAvailable: async () => false, fetchImpl: async () => { throw new Error('unexpected network'); }, fleet });
  installFraymusOsRoutes(app, { os });
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise(resolve => { server.close(() => resolve()); db.close(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { db, os, base, dataDir };
}

async function upload(base, files) {
  const form = new FormData();
  for (const [name, bytes, type] of files) form.append('files', new Blob([bytes], { type }), name);
  const response = await fetch(`${base}/api/fraymus-os/attachments`, { method: 'POST', body: form });
  return { status: response.status, json: await response.json() };
}

test('types, names and chunks', () => {
  assert.equal(attachmentType('Report.PDF').kind, 'document');
  assert.equal(attachmentType('photo.jpeg').kind, 'image');
  assert.equal(attachmentType('notes.md').kind, 'text');
  assert.equal(attachmentType('memo.docx').mime, 'application/zip');
  assert.equal(attachmentType('setup.exe'), null);
  assert.equal(cleanName('C:\\Users\\x\\..\\secret<1>.txt'), 'secret1.txt', 'no folders or reserved characters survive');
  const { chunks, truncated } = chunkText(`${'a'.repeat(1000)}\n\n${'b'.repeat(1000)}\n\n${'c'.repeat(300)}`, 1500);
  assert.equal(chunks.length, 2);
  assert.equal(truncated, false);
  assert.ok(chunks.every(c => c.length <= 1500));
});

test('uploads go to the shelf or uploads, never return a server path, and refuse unknown types', async t => {
  const { base, dataDir } = await harness(t, null);
  const sent = await upload(base, [['cat.png', PNG, 'image/png'], ['notes.txt', 'hello world', 'text/plain'], ['tool.exe', 'MZ', 'application/octet-stream']]);
  assert.equal(sent.status, 201);
  assert.equal(sent.json.attachments.length, 2);
  assert.equal(sent.json.refused.length, 1);
  assert.match(sent.json.refused[0].error, /not supported/);
  const [img, txt] = sent.json.attachments;
  assert.equal(img.kind, 'image');
  assert.match(img.shelfFile, /^\d+-att-[0-9a-f]{8}\.png$/, 'a picture gets a bare shelf name the Looks tools accept');
  assert.ok(existsSync(join(dataDir, 'media', img.shelfFile)));
  assert.equal(txt.shelfFile, null);
  assert.ok(!JSON.stringify(sent.json).includes(dataDir.replace(/\\/g, '\\\\')), 'no server path in the reply');
  const none = await upload(base, [['x.exe', 'MZ', 'application/octet-stream']]);
  assert.equal(none.status, 415);
});

test('a command with files runs the agent with a description of each file and the reading tools pinned', async t => {
  let started = null;
  const fleet = {
    startRun: (_user, _agentId, text, threadId, opts) => {
      started = { text, opts };
      h.db.prepare("INSERT INTO runs (id, status, error, steps) VALUES ('run-a', 'done', NULL, 1)").run();
      h.db.prepare("INSERT INTO messages (run_id, role, content) VALUES ('run-a', 'assistant', 'Here is the 8-bit version.')").run();
      return { runId: 'run-a', threadId: threadId || 'thread-a' };
    },
    toolNames: () => [], listAgents: () => [], decideApproval: async () => ({}), modelCallsForRun: () => [], lastModelCall: () => null,
  };
  const h = await harness(t, fleet);
  const { json } = await upload(h.base, [['cat.png', PNG, 'image/png'], ['notes.txt', 'hello', 'text/plain']]);
  const ids = json.attachments.map(a => a.id);
  const response = await fetch(`${h.base}/api/fraymus-os/command`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Make the picture 8-bit', attachments: ids }) });
  assert.equal(response.status, 202);
  const { sessionId } = await response.json();
  let session;
  for (let i = 0; i < 100; i += 1) {
    session = await (await fetch(`${h.base}/api/fraymus-os/sessions/${sessionId}`)).json();
    if (session.state !== 'thinking') break;
    await delay(20);
  }
  assert.equal(session.state, 'idle');
  assert.match(started.text, /^Make the picture 8-bit\n\n\[Attached files/);
  assert.ok(started.text.includes(ids[0]) && started.text.includes(json.attachments[0].shelfFile), 'the agent is told the id and the shelf name');
  assert.match(started.text, /looks\.convert/);
  assert.deepEqual(started.opts.pinTools, ['attachment.read', 'attachment.absorb', 'looks.convert', 'looks.list']);
  const user = session.turns.find(turn => turn.role === 'user');
  assert.equal(user.text, 'Make the picture 8-bit', 'the transcript keeps the words the person typed');
  assert.deepEqual(user.attachments.map(a => a.name), ['cat.png', 'notes.txt']);

  const missing = await fetch(`${h.base}/api/fraymus-os/command`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'read it', attachments: ['att_nope'] }) });
  assert.equal(missing.status, 404);
});

test('attachment tools read text and absorb it into the calling agent\'s memory', async () => {
  const db = new Database(':memory:');
  const store = createAttachmentStore({ db, dataDir: scratchDir('tools') });
  const row = store.save({ buffer: Buffer.from(`Chapter one.\n\n${'Fact. '.repeat(4000)}`), name: 'book.md' });
  const stored = [];
  const tools = Object.fromEntries(createAttachmentTools(store, { storeMemory: (...args) => stored.push(args) }).map(tool => [tool.name, tool]));
  const first = await tools['attachment.read'].execute({ args: { id: row.id } });
  assert.equal(first.method, 'text');
  assert.match(first.text, /^Chapter one/);
  assert.ok(first.nextOffset > 0 && first.nextOffset < first.totalChars, 'a long file comes back in pages');
  assert.ok(JSON.stringify({ result: first }).length <= tools['attachment.read'].maxResultChars, 'a page fits under the bound the tool declares');
  assert.equal(boundResult(JSON.stringify({ result: first }), 'attachment.read', tools['attachment.read'].maxResultChars).spilled, false, 'so the harness passes it whole');
  let all = first.text, page = first;
  while (page.nextOffset) { page = await tools['attachment.read'].execute({ args: { id: row.id, offset: page.nextOffset } }); all += page.text; }
  assert.equal(all.length, first.totalChars, 'reading every page returns the whole file');
  const absorbed = await tools['attachment.absorb'].execute({ args: { id: row.id, note: 'a test book' } }, { agentId: 'fraymus_prime' });
  assert.equal(absorbed.absorbed, stored.length);
  assert.ok(stored.length >= 2);
  assert.deepEqual(stored[0].slice(0, 3), ['fraymus_prime', 'document', `attachment:${row.id}:1`]);
  assert.match(stored[0][3], /^\[book\.md — a test book, part 1\//);
  await assert.rejects(tools['attachment.read'].execute({ args: { id: 'att_missing' } }), /not found/);
  db.close();
});

test('the harness bounds a long one-line result by characters, without repeating it', () => {
  const line = JSON.stringify({ result: { text: 'x'.repeat(9000) + 'END' } });
  const { bounded, spilled } = boundResult(line, 'attachment.read');
  assert.equal(spilled, true);
  assert.ok(bounded.length < BOUND_MAX_CHARS + 300, `bounded to about the limit, got ${bounded.length}`);
  assert.match(bounded, /chars omitted/);
  assert.ok(bounded.endsWith('END"}}'), 'the tail is the real end of the result');
  assert.equal(boundResult(line, 'big', 12000).spilled, false, 'a tool that declares a larger bound gets its result whole');
  const short = boundResult('{"ok":true}', 't');
  assert.equal(short.spilled, false);
});

test('PDF pages without a text layer are read by OCR, capped, and the rest keep their own text', async () => {
  const pageText = ['Page one has a real text layer with plenty of words on it.', '', 'x'];
  let text = '', spans = [];
  pageText.forEach((t, i) => { if (!t) return; const start = text.length + (text ? 2 : 0); text += (text ? '\n\n' : '') + t; spans.push({ page: i + 1, start, end: text.length }); });
  const asked = [];
  const read = await pdfTextWithOcr({ pages: 3, text, spans }, async n => { asked.push(n); return n === 2 ? 'Scanned words on page two' : ''; });
  assert.deepEqual(asked, [2, 3], 'only the thin pages are rendered');
  assert.deepEqual(read.ocrPages, [2]);
  assert.match(read.text, /^Page one has a real text layer/);
  assert.match(read.text, /\[Page 2 — read by OCR\]\nScanned words on page two/);
  const capped = await pdfTextWithOcr({ pages: 5, text: '', spans: [] }, async n => `p${n}`, { maxPages: 2 });
  assert.deepEqual(capped.ocrPages, [1, 2]);
  assert.deepEqual(capped.skippedPages, [3, 4, 5]);
  const whole = await pdfTextWithOcr({ pages: 1, text: pageText[0], spans: [{ page: 1, start: 0, end: pageText[0].length }] }, async () => { throw new Error('should not OCR'); });
  assert.equal(whole.ocrPages.length, 0);
});

test('audio is transcribed by Whisper on a worker when one can take it', async () => {
  const db = new Database(':memory:');
  const asked = [];
  const store = createAttachmentStore({ db, dataDir: scratchDir('audio'), transcribeOnWorker: async (row, bytes) => { asked.push([row.ext, bytes.length]); return { text: '  Vaughn said the monitor did a good job.  ', by: 'home' }; } });
  const row = store.save({ buffer: Buffer.from('RIFF....WAVEfmt '), name: 'note.wav' });
  const read = await store.readText(row.id);
  assert.deepEqual(asked, [['wav', 16]]);
  assert.equal(read.method, 'whisper:home');
  assert.equal(read.text, 'Vaughn said the monitor did a good job.');
  db.close();
});

test('a paste longer than the command limit becomes a text attachment the agent reads, not a refusal', async t => {
  let started = null;
  const fleet = {
    startRun: (_user, _agentId, text, threadId, opts) => {
      started = { text, opts };
      h.db.prepare("INSERT INTO runs (id, status, error, steps) VALUES ('run-p', 'done', NULL, 1)").run();
      h.db.prepare("INSERT INTO messages (run_id, role, content) VALUES ('run-p', 'assistant', 'Read it.')").run();
      return { runId: 'run-p', threadId: threadId || 'thread-p' };
    },
    toolNames: () => [], listAgents: () => [], decideApproval: async () => ({}), modelCallsForRun: () => [], lastModelCall: () => null,
  };
  const h = await harness(t, fleet);
  const long = 'Summarise this log.\n' + 'line of a long pasted log with numbers 12345\n'.repeat(400);
  assert.ok(long.length > 8000);
  const response = await fetch(`${h.base}/api/fraymus-os/command`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: long }) });
  assert.equal(response.status, 202);
  const { sessionId } = await response.json();
  let session;
  for (let i = 0; i < 100; i += 1) {
    session = await (await fetch(`${h.base}/api/fraymus-os/sessions/${sessionId}`)).json();
    if (session.state !== 'thinking') break;
    await delay(20);
  }
  const user = session.turns.find(turn => turn.role === 'user');
  assert.ok(user.text.length < 2000, 'the turn keeps only the opening');
  assert.match(user.text, /^Summarise this log\./);
  assert.match(user.text, /attached as pasted-text-.*\.txt/);
  assert.equal(user.attachments.length, 1);
  assert.equal(user.attachments[0].kind, 'text');
  assert.equal(user.attachments[0].bytes, Buffer.byteLength(long.trim()), 'the whole paste is in the file');
  assert.ok(started.opts.pinTools.includes('attachment.read'));
});
