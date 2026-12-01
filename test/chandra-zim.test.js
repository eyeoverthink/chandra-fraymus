import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { collectBook } from '../scripts/build-chandra-zim.mjs';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'chandra-zim-')), data = join(dir, 'data');
  mkdirSync(join(data, 'creations', 'make-1'), { recursive: true });
  writeFileSync(join(data, 'creations', 'make-1', 'lineage.json'), JSON.stringify({ request: 'a flat film about tides', plan: { style: 'flat' }, script: { title: 'Why the sea moves', shots: [{ say: 'The Moon pulls the water.' }, { say: 'Twice a day it rises.' }] }, facts: { source: 'Wikipedia, "Tide"', url: 'https://en.wikipedia.org/?curid=1' }, output: { file: 'x.mp4', seconds: 20 }, madeAt: '2026-11-14T00:00:00Z' }));
  mkdirSync(join(data, 'creations', 'make-2'), { recursive: true });
  writeFileSync(join(data, 'creations', 'make-2', 'lineage.json'), JSON.stringify({ request: 'an 8-bit short', plan: { style: '8bit' }, script: { title: 'Pixel', scenes: [{ say: 'hi' }] }, output: { file: 'y.mp4' } }));
  for (const slug of ['skye-new', 'skye-old']) {
    mkdirSync(join(data, 'sites', slug), { recursive: true });
    writeFileSync(join(data, 'sites', slug, 'index.html'), `<html><body>${slug}</body></html>`);
    writeFileSync(join(data, 'sites', slug, 'page.json'), '{}');
    writeFileSync(join(data, 'sites', slug, 'preview.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  }
  mkdirSync(join(data, 'rea'), { recursive: true });
  writeFileSync(join(data, 'rea', 'r1.md'), '# What module X does\n\n- PROVEN: it exports y');
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE worlds (id TEXT, request TEXT, status TEXT, slug TEXT, spec TEXT, completed_at INTEGER);
    CREATE TABLE games (id TEXT, request TEXT, status TEXT, slug TEXT, spec TEXT, completed_at INTEGER);
    CREATE TABLE forged_skills (name TEXT, description TEXT, examples TEXT, code TEXT, calls INTEGER, status TEXT);`);
  db.prepare(`INSERT INTO worlds VALUES ('w1', 'isle of skye', 'completed', 'skye-new', '{"name":"Isle of Skye"}', 2)`).run();
  db.prepare(`INSERT INTO worlds VALUES ('w0', 'isle of skye', 'completed', 'skye-old', '{"name":"Isle of Skye"}', 1)`).run();
  db.prepare(`INSERT INTO forged_skills VALUES ('skill.palindrome_checker', 'Checks a palindrome', '[{"input":{"text":"aba"},"expect":"true"}]', 'console.log(1)', 7, 'active')`).run();
  db.prepare(`INSERT INTO forged_skills VALUES ('skill.broken', 'x', '[]', 'x', 0, 'failed')`).run();
  return { dir, data, db };
}

test('the book keeps checked output only, says films are drafts, and keeps one world per place', () => {
  const { dir, data, db } = fixture();
  try {
    const { pages, sections, skipped } = collectBook({ root: dir, dataDir: data, db });
    assert.deepEqual(Object.fromEntries(Object.entries(sections).map(([k, v]) => [k, v.length])), { films: 1, worlds: 1, games: 0, skills: 1, reports: 1 });
    assert.deepEqual(skipped, []);
    const film = pages.find(p => p.path === 'films/make-1');
    assert.match(film.html, /no person has reviewed them/);
    assert.match(film.html, /The Moon pulls the water\./); assert.match(film.html, /Wikipedia, &quot;Tide&quot;/);
    assert.ok(!pages.some(p => p.path === 'films/make-2'), 'an 8-bit film has no narration to keep');
    assert.equal(sections.worlds[0].path, 'worlds/skye-new/index.html', 'the newest build of a place');
    assert.ok(pages.some(p => p.path === 'worlds/skye-new/preview.png' && p.mimetype === 'image/png' && p.file), 'pictures beside a page go in as files');
    assert.ok(!pages.some(p => p.path.endsWith('page.json')));
    assert.equal(sections.skills[0].title, 'Palindrome checker (skill.palindrome_checker)', 'titled in words, prefix not doubled');
    assert.equal(pages[0].path, 'index'); assert.match(pages[0].html, /Walkable worlds \(1\)/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

const PY = process.env.OFFLINE_WIKI_PYTHON || 'F:/Claude-Work/offline-vault/tools/zim-env/Scripts/python.exe';
const hasLibzim = existsSync(PY) && spawnSync(PY, ['-I', '-c', 'import libzim'], { encoding: 'utf8' }).status === 0;
test('the book is written as a real ZIM with its own title and pictures', { skip: !hasLibzim && 'no Python with libzim' }, () => {
  const { dir, data, db } = fixture();
  try {
    const { pages } = collectBook({ root: dir, dataDir: data, db });
    const spec = join(dir, 'b.json'), zim = join(dir, 'b.zim'), script = join(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'offline-wiki.py');
    writeFileSync(spec, JSON.stringify({ main: 'index', meta: { Name: 'chandra_en_library', Title: 'Chandra Library', Date: '2026-12-01' }, pages }));
    const made = spawnSync(PY, ['-I', script, zim, 'make', spec], { encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const info = JSON.parse(spawnSync(PY, ['-I', script, zim, 'info'], { encoding: 'utf8' }).stdout.trim().split('\n').pop());
    assert.equal(info.title, 'Chandra Library'); assert.equal(info.fulltext, true);
    assert.equal(info.articles, pages.filter(p => p.html).length, 'pages are articles, pictures are not');
    const hits = JSON.parse(spawnSync(PY, ['-I', script, zim, 'search', 'palindrome checker', '3'], { encoding: 'utf8' }).stdout.trim().split('\n').pop());
    assert.equal(hits[0].path, 'skills/palindrome-checker');
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});
