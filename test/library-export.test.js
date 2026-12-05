// The artifact library's way out: every kind is listed with a download link, one item downloads in its own format,
// a bundle carries how it was made, and an export is one valid ZIP with an index. ZIPs are checked by Python's zipfile
// (every entry's CRC), so a stream that only looks like a ZIP fails.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const dir = mkdtempSync(join(tmpdir(), 'chandra-library-'));
process.env.CHANDRA_DATA_DIR = dir;
// the database lives in the scratch folder too: close it first, or Windows will not remove the folder
test.after(async () => { try { (await import('../server/db.js')).db.close(); } catch (_) { /* already closed */ } rmSync(dir, { recursive: true, force: true }); });

function fill() {
  const w = (p, data) => { mkdirSync(join(dir, p, '..'), { recursive: true }); writeFileSync(join(dir, p), data); };
  w('media/1796000000001-aaaa.png', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  w('media/1796000000002-bbbb.glb', Buffer.from('glTF\x02\x00\x00\x00', 'binary'));
  w('video/1796000000003-cccc.mp4', Buffer.alloc(4096, 7));
  w('video/1796000000005-eeee.mp4', Buffer.alloc(2048, 9));
  w('music/1796000000004-dddd.mp3', Buffer.alloc(2048, 3));
  w('sites/union-square-test/index.html', '<!doctype html><title>Union Square</title><script>ChandraCity.mount(x)</script>');
  w('sites/union-square-test/place.json', '{"lat":37.78}');
  w('sites/a-game/index.html', '<title>Candy</title><script>ChandraPlatformer.mount(x)</script>');
  w('creations/take-0123abcd/take.json', JSON.stringify({ kind: 'chandra-take', durationS: 5.8, frames: [[0, 0, 0, 0, 0, 0]] }));
  w('creations/take-0123abcd/depth.mp4', Buffer.alloc(1024, 1));
  w('creations/make-11112222-1/comic.pdf', '%PDF-1.4 test');
  w('creations/make-11112222-1/lineage.json', '{"request":"a comic"}');
  w('wiki/repo/Architecture.md', '# Architecture\nhello');
}
const zipOk = file => {
  const py = process.env.PYTHON || 'python';
  const r = spawnSync(py, ['-I', '-c', 'import sys, zipfile, json; z = zipfile.ZipFile(sys.argv[1]); bad = z.testzip(); print(json.dumps({"bad": bad, "names": z.namelist()}))', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};

test('every kind is listed, downloads in its own format, bundles carry how it was made, exports are one valid ZIP', async t => {
  if (spawnSync(process.env.PYTHON || 'python', ['-I', '-c', 'print(1)']).status !== 0) { t.skip('python is not available'); return; }
  fill();
  const express = (await import('express')).default;
  const { installHermesRoutes, listArtifacts } = await import('../server/hermes/free-tools.js');
  const { installLibraryRoutes } = await import('../server/library/export.js');
  const { db } = await import('../server/db.js');
  db.exec(`CREATE TABLE IF NOT EXISTS creation_jobs (id TEXT PRIMARY KEY, request TEXT, kind TEXT, style TEXT, status TEXT, stage TEXT, progress REAL, plan TEXT, script TEXT, title TEXT, output TEXT, error TEXT, source TEXT, agent_id TEXT, seconds REAL, created_at INTEGER, started_at INTEGER, completed_at INTEGER)`);
  db.prepare(`INSERT OR REPLACE INTO creation_jobs (id, request, kind, status, output, created_at) VALUES (?, ?, 'video', 'completed', ?, 1)`).run('make-11112222-1', 'a comic', JSON.stringify({ file: '1796000000003-cccc.mp4', folder: join(dir, 'creations', 'make-11112222-1') }));

  db.prepare(`INSERT OR REPLACE INTO media_meta (file, kind, op, prompt, params, source, created_at) VALUES (?, 'video', 'from-take', 'a dusk street', ?, 'looks', 1)`).run('1796000000005-eeee.mp4', JSON.stringify({ take: 'take-0123abcd', seed: 7 }));
  const L = listArtifacts({ limit: 100 });
  const kinds = new Set(L.artifacts.map(a => a.kind));
  for (const k of ['site', 'take', 'document', 'wiki', 'image', 'video', 'audio', 'model']) assert.ok(kinds.has(k), `lists ${k}`);
  assert.equal(L.artifacts.find(a => a.id === 'union-square-test').siteType, 'city');
  assert.equal(L.artifacts.find(a => a.id === 'a-game').siteType, 'game');
  assert.ok(L.artifacts.every(a => a.download && a.download.startsWith('/api/library/download?')), 'every item has a download link');
  const page2 = listArtifacts({ limit: 3, offset: 3 });
  assert.equal(page2.offset, 3); assert.equal(page2.artifacts.length, 3); assert.ok(page2.hasMore);

  const app = express(); installHermesRoutes(app, { express }); installLibraryRoutes(app);
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, save) => { const r = await fetch(base + path); const buf = Buffer.from(await r.arrayBuffer()); if (save) writeFileSync(join(dir, save), buf); return { r, buf }; };

  // one file, as itself
  let { r, buf } = await get('/api/library/download?kind=model&id=1796000000002-bbbb.glb');
  assert.equal(r.status, 200); assert.match(r.headers.get('content-disposition'), /attachment; filename="1796000000002-bbbb.glb"/); assert.equal(buf.slice(0, 4).toString(), 'glTF');
  ({ r } = await get('/api/library/download?kind=document&id=creations%2Fmake-11112222-1%2Fcomic.pdf'));
  assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'application/pdf');
  // a folder, as a ZIP
  ({ r } = await get('/api/library/download?kind=site&id=union-square-test', 'site.zip'));
  assert.equal(r.status, 200);
  let z = zipOk(join(dir, 'site.zip'));
  assert.equal(z.bad, null); assert.deepEqual(z.names.sort(), ['union-square-test/index.html', 'union-square-test/place.json']);
  // nothing outside the library
  for (const bad of ['kind=site&id=..%2F..', 'kind=document&id=creations%2F..%2F..%2Fx.pdf', 'kind=image&id=..%2Fchandra.db', 'kind=nope&id=x']) assert.equal((await get('/api/library/download?' + bad)).r.status, 404, bad);

  // a bundle: the film, how it was made, and the folder it was made in
  ({ r } = await get('/api/library/bundle?kind=video&id=1796000000003-cccc.mp4', 'bundle.zip'));
  assert.equal(r.status, 200);
  z = zipOk(join(dir, 'bundle.zip'));
  assert.equal(z.bad, null);
  for (const n of ['artifact/1796000000003-cccc.mp4', 'provenance.json', 'made-in/make-11112222-1/lineage.json', 'made-in/make-11112222-1/comic.pdf']) assert.ok(z.names.includes(n), `bundle holds ${n}`);

  // a film made from a camera take carries the take: its path and its passes
  ({ r } = await get('/api/library/bundle?kind=video&id=1796000000005-eeee.mp4', 'from-take.zip'));
  z = zipOk(join(dir, 'from-take.zip'));
  for (const n of ['artifact/1796000000005-eeee.mp4', 'provenance.json', 'made-from/take-0123abcd/take.json', 'made-from/take-0123abcd/depth.mp4']) assert.ok(z.names.includes(n), `from-take bundle holds ${n}`);

  // the whole library, with an index
  const est = (await (await fetch(`${base}/api/library/export/estimate`)).json());
  assert.ok(est.items >= 9 && est.fits, JSON.stringify(est));
  ({ r } = await get('/api/library/export', 'all.zip'));
  assert.equal(r.status, 200);
  z = zipOk(join(dir, 'all.zip'));
  assert.equal(z.bad, null, 'every entry passes its CRC');
  for (const n of ['index.json', 'index.csv', 'model/1796000000002-bbbb.glb', 'site/union-square-test/index.html', 'take/take-0123abcd/take.json', 'wiki/Architecture.md']) assert.ok(z.names.includes(n), `export holds ${n}`);
  const py = spawnSync(process.env.PYTHON || 'python', ['-I', '-c', 'import sys, zipfile, json; print(json.dumps(json.loads(zipfile.ZipFile(sys.argv[1]).read("index.json"))["items"][0]))', join(dir, 'all.zip')], { encoding: 'utf8' });
  assert.ok(JSON.parse(py.stdout).path, 'index rows say where each item is');
  // one kind only
  ({ r } = await get('/api/library/export?kind=site', 'sites.zip'));
  z = zipOk(join(dir, 'sites.zip'));
  assert.ok(z.names.every(n => n.startsWith('site/') || n.startsWith('index.')), 'a kind export holds only that kind');
  assert.ok(existsSync(join(dir, 'sites.zip')));
});

test('documents the browser can show inline: PDFs and text, never anything else', async () => {
  const { inlineDocument } = await import('../server/library/export.js');
  assert.equal(inlineDocument('bread_guardians_comic.pdf'), 'pdf');
  assert.equal(inlineDocument('notes.MD'), 'text');
  assert.equal(inlineDocument('page.html'), 'text'); // served as text/plain, so it cannot run
  assert.equal(inlineDocument('deck.pptx'), null);
  assert.equal(inlineDocument('clip.mp3'), null);
});
