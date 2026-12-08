// Creation Studio maker bodies + Library shelf normalizers (client pure helpers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMakerBody, musicOptions, voiceOptions, brandKitImages } from '../client/src/panels/creationStudio.js';
import { fromStudioJobs, fromMusic, fromArtifacts, fromSites, fromAppBuilds, fromLooksJobs, mergeShelf, artifactHref } from '../client/src/nexus/libraryShelf.js';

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

test('release maker body asks for style release + song id and keeps the caller note', () => {
  const body = buildMakerBody({ id: 'release', fields: [] }, { song: 'music-xyz', request: 'release with lyric video' });
  assert.equal(body.style, 'release');
  assert.equal(body.song, 'music-xyz');
  assert.equal(body.request, 'release with lyric video');
  assert.equal(buildMakerBody({ id: 'release', fields: [] }, { song: 'music-xyz' }).request, 'release of this song');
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

test('music and voice option lists skip unfinished songs and include silent + cascade voices', () => {
  assert.deepEqual(musicOptions([
    { id: 'music-1', status: 'completed', request: 'folk song', plan: { title: 'Tide' } },
    { id: 'music-2', status: 'queued', request: 'not ready' },
  ]).map(o => o.value), ['music-1']);
  const voices = voiceOptions({
    voiceStudio: { voices: { hero: 'vaughn-one', robot: 'overlord' } },
    voices: { hero: { voice: 'en-US-GuyNeural' } },
    allowed: ['cast-alice'],
  });
  assert.equal(voices[0].value, '');
  assert.equal(voices[1].value, 'silent');
  assert.ok(voices.some(v => v.value === 'vaughn-one'));
  assert.ok(voices.some(v => v.value === 'en-US-GuyNeural'));
  assert.ok(voices.some(v => v.value === 'cast-alice'));
  assert.deepEqual(brandKitImages([{ id: 'a.png' }, { id: 'b.gif' }, { id: 'c.webp' }, { id: 'd.mp4' }]).map(o => o.value), ['a.png', 'c.webp']);
});

test('library shelf normalizers mark studio / music / sites / apps / looks / artifacts', () => {
  const rows = mergeShelf(
    fromStudioJobs([{ id: 'make-1', request: 'spot', style: 'commercial', status: 'completed', created_at: '2026-12-07T10:00:00Z', package: '/api/studio/create/make-1/package' }]),
    fromLooksJobs([{ id: 'look-1', prompt: 'a hill', status: 'done', createdAt: '2026-12-07T11:00:00Z' }]),
    fromMusic([{ id: 'music-1', status: 'completed', request: 'song', createdAt: '2026-12-07T12:00:00Z', file: 'a.wav' }]),
    fromArtifacts([{ id: '1.png', kind: 'image', title: 'Still', at: Date.parse('2026-12-07T13:00:00Z'), media: '/api/hermes/artifacts/media?kind=image&id=1.png', download: '/api/library/download?kind=image&id=1.png' }]),
    fromSites([{ slug: 'harbor', name: 'Harbor', live: true, updatedAt: '2026-12-07T14:00:00Z' }]),
    fromSites([{ slug: 'drafty', name: 'Drafty', live: false, updatedAt: '2026-12-07T09:00:00Z' }]),
    fromAppBuilds([{ id: 'app-1', plan: { name: 'Todo' }, status: 'awaiting_approval', createdAt: '2026-12-07T15:00:00Z' }]),
  );
  assert.equal(rows.find(r => r._source === 'studio').package, '/api/studio/create/make-1/package');
  assert.equal(rows.find(r => r.id === 'harbor').status, 'published');
  assert.equal(rows.find(r => r.id === 'harbor').href, '/sites/harbor/');
  assert.equal(rows.find(r => r.id === 'drafty').status, 'draft');
  assert.equal(rows.find(r => r.id === 'drafty').href, null);
  assert.equal(rows.find(r => r._source === 'app')._label, 'Todo');
  assert.equal(artifactHref({ media: '/api/hermes/artifacts/media?kind=image&id=1.png', download: '/api/library/download?kind=image&id=1.png' }), '/api/hermes/artifacts/media?kind=image&id=1.png');
  assert.equal(rows.find(r => r.id === '1.png').media, '/api/hermes/artifacts/media?kind=image&id=1.png');
});
