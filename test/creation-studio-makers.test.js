// Creation Studio maker bodies + Library shelf normalizers (client pure helpers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMakerBody, musicOptions, voiceOptions } from '../client/src/panels/creationStudio.js';
import { fromStudioJobs, fromMusic, fromArtifacts, fromSites, fromAppBuilds, fromLooksJobs, mergeShelf } from '../client/src/nexus/libraryShelf.js';

test('commercial maker body nests brand kit fields under commercial + style commercial', () => {
  const body = buildMakerBody({ id: 'commercial', fields: [] }, {
    request: 'a 30 second spot for Northlight',
    seconds: '30',
    brand: 'Northlight',
    logo: 'logo.png',
    product: 'bike.png',
    music: 'music-abc',
    voice: 'silent',
  });
  assert.equal(body.style, 'commercial');
  assert.equal(body.request, 'a 30 second spot for Northlight');
  assert.equal(body.seconds, 30);
  assert.equal(body.voice, 'silent');
  assert.deepEqual(body.commercial, { brand: 'Northlight', logo: 'logo.png', product: 'bike.png', music: 'music-abc', voice: 'silent' });
});

test('release maker body asks for style release + song id', () => {
  const body = buildMakerBody({ id: 'release', fields: [] }, { song: 'music-xyz', request: 'release with lyric video' });
  assert.equal(body.style, 'release');
  assert.equal(body.song, 'music-xyz');
  assert.match(body.request, /release/);
});

test('generic maker body keeps field types and skips empties', () => {
  const maker = {
    id: 'make',
    fields: [
      { key: 'request', type: 'area' },
      { key: 'seconds', type: 'number' },
      { key: 'kind', type: 'select' },
      { key: 'instrumental', type: 'bool' },
    ],
  };
  const body = buildMakerBody(maker, { request: 'a film', seconds: '12', kind: '', instrumental: false });
  assert.deepEqual(body, { request: 'a film', seconds: 12 });
});

test('music and voice option lists skip unfinished songs and include silent', () => {
  assert.deepEqual(musicOptions([
    { id: 'music-1', status: 'completed', request: 'folk song', plan: { title: 'Tide' } },
    { id: 'music-2', status: 'queued', request: 'not ready' },
  ]).map(o => o.value), ['music-1']);
  const voices = voiceOptions({ voiceStudio: { voices: { hero: 'vaughn-one', robot: 'overlord' } }, allowed: ['cast-alice'] });
  assert.equal(voices[0].value, '');
  assert.equal(voices[1].value, 'silent');
  assert.ok(voices.some(v => v.value === 'vaughn-one'));
  assert.ok(voices.some(v => v.value === 'cast-alice'));
});

test('library shelf normalizers mark studio / music / sites / apps / looks / artifacts', () => {
  const rows = mergeShelf(
    fromStudioJobs([{ id: 'make-1', request: 'spot', style: 'commercial', status: 'completed', created_at: '2026-12-07T10:00:00Z', package: '/api/studio/create/make-1/package' }]),
    fromLooksJobs([{ id: 'look-1', prompt: 'a hill', status: 'done', createdAt: '2026-12-07T11:00:00Z' }]),
    fromMusic([{ id: 'music-1', status: 'completed', request: 'song', createdAt: '2026-12-07T12:00:00Z', file: 'a.wav' }]),
    fromArtifacts([{ id: '1.png', kind: 'image', title: 'Still', at: Date.parse('2026-12-07T13:00:00Z') }]),
    fromSites([{ slug: 'harbor', brand: { name: 'Harbor' }, published: true, updatedAt: '2026-12-07T14:00:00Z' }]),
    fromAppBuilds([{ id: 'app-1', plan: { name: 'Todo' }, status: 'awaiting_approval', createdAt: '2026-12-07T15:00:00Z' }]),
  );
  assert.deepEqual(rows.map(r => r._source), ['app', 'site', 'shelf', 'music', 'looks', 'studio']);
  assert.equal(rows.find(r => r._source === 'studio').package, '/api/studio/create/make-1/package');
  assert.equal(rows.find(r => r._source === 'site')._label, 'Harbor');
  assert.equal(rows.find(r => r._source === 'app')._label, 'Todo');
});
