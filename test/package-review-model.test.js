// The Creation Studio's review screen data mapping (client/src/panels/packageReview.js): a package from
// GET /api/studio/create/:id/package becomes files grouped by shape with players and judged numbers, caption
// previews, brand/product assets, the end-card check and the approval state (none / approved / changed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewModel, approvalState, measuredOf, playerOf, reviewableJobs, TARGET } from '../client/src/panels/packageReview.js';

const commercial = {
  spec: 'chandra-package/1', kind: 'commercial', title: 'Tideline', job: 'make-abc12345', seconds: 30, ok: true, problems: [],
  notes: ['Music: synth.', 'Product picture: plain background removed on the CPU, on shots 3, 6.'],
  files: [
    { name: 't-9x16-15s.mp4', kind: 'video', role: '9:16 15 s cut-down', shape: '9:16', seconds: 15, measured: { integrated: -14.5, truePeak: -2.2, lra: 4.5 }, ok: true, cutdown: true },
    { name: 't-16x9.mp4', kind: 'video', role: '16:9 spot', shape: '16:9', seconds: 30, measured: { integrated: -14.1, truePeak: -2.8, lra: 4.4 }, ok: true },
    { name: 't-9x16.mp4', kind: 'video', role: '9:16 spot', shape: '9:16', seconds: 30, measured: { integrated: -14.0, truePeak: -0.4, lra: 4.4 }, ok: true },
    { name: 't-1x1.mp4', kind: 'video', role: '1:1 spot', shape: '1:1', seconds: 30, measured: { integrated: -16.2, truePeak: -3, lra: 4 }, ok: true },
    { name: 't.srt', kind: 'captions', role: 'captions (SRT)' }, { name: 't.vtt', kind: 'captions', role: 'captions (VTT)' },
  ],
  captionsPreview: { 't.srt': [{ at: '00:00:00,500', until: '00:00:01,700', text: 'A perfect beach' }] },
  brand: { name: 'Tideline', logo: 'logo.png', product: 'product.png' }, product: { method: 'plain background removed', shots: [3, 6] },
  endCard: { ok: true, shapes: { '16:9': { ok: true, arrangement: 'beside', problems: [] }, '9:16': { ok: true, arrangement: 'below', problems: [] } } },
  approval: null, zip: '/api/studio/create/make-abc12345/package.zip', fileUrl: '/api/studio/create/make-abc12345/files/',
};

test('review model: files grouped by shape (16:9, 9:16, 1:1; full spot before its cut-down), players and URLs', () => {
  const m = reviewModel(commercial);
  assert.deepEqual(m.groups.map(g => g.key), ['16:9', '9:16', '1:1']);
  assert.deepEqual(m.groups[1].files.map(f => f.name), ['t-9x16.mp4', 't-9x16-15s.mp4'], 'the full spot first, then its cut-down');
  assert.equal(m.groups[0].files[0].player, 'video');
  assert.equal(m.groups[0].files[0].url, '/api/studio/create/make-abc12345/files/t-16x9.mp4');
  assert.equal(m.groups[0].files[0].seconds, '30.000 s');
  assert.equal(m.zipUrl, commercial.zip); assert.equal(m.approveUrl, '/api/studio/create/make-abc12345/approve');
  assert.equal(m.kindLabel, 'Commercial'); assert.equal(m.title, 'Tideline');
});

test('review model: measured numbers formatted and judged against −14 LUFS ±1 and TP ≤ −1 dBTP', () => {
  const m = reviewModel(commercial), byName = Object.fromEntries(m.groups.flatMap(g => g.files).map(f => [f.name, f]));
  assert.equal(byName['t-16x9.mp4'].lufs, '−14.1 LUFS'); assert.equal(byName['t-16x9.mp4'].truePeak, '−2.8 dBTP'); assert.equal(byName['t-16x9.mp4'].lra, '4.4 LU');
  assert.equal(byName['t-16x9.mp4'].lufsOk, true); assert.equal(byName['t-16x9.mp4'].peakOk, true); assert.equal(byName['t-16x9.mp4'].ok, true);
  assert.equal(byName['t-9x16.mp4'].peakOk, false, '−0.4 dBTP is over the ceiling'); assert.equal(byName['t-9x16.mp4'].ok, false);
  assert.equal(byName['t-1x1.mp4'].lufsOk, false, '−16.2 is 2.2 LU off');
  assert.deepEqual(m.summary.offTarget.sort(), ['t-1x1.mp4', 't-9x16.mp4']);
  assert.deepEqual(measuredOf(null), { lufs: null, truePeak: null, lra: null, lufsOk: null, peakOk: null });
  assert.equal(TARGET.lufs, -14);
});

test('review model: captions with previews, assets used, end card per shape, notes without the product line', () => {
  const m = reviewModel(commercial);
  assert.deepEqual(m.captions.map(c => [c.name, c.format, c.cues?.length ?? null]), [['t.srt', 'SRT', 1], ['t.vtt', 'VTT', null]]);
  assert.ok(!m.groups.some(g => g.files.some(f => f.kind === 'captions')), 'captions are not in the shape groups');
  const a = Object.fromEntries(m.assets.map(x => [x.label, x.value]));
  assert.equal(a.Brand, 'Tideline'); assert.equal(a.Logo, 'logo.png'); assert.equal(a['Product picture'], 'product.png'); assert.match(a['Product shown'], /shots 3, 6/);
  assert.deepEqual(m.endCard.shapes.map(s => [s.shape, s.ok, s.arrangement]), [['16:9', true, 'beside'], ['9:16', true, 'below']]);
  assert.deepEqual(m.notes, ['Music: synth.']);
  // an older manifest with no brand field still names the product from its notes
  const old = reviewModel({ ...commercial, brand: undefined, product: undefined });
  assert.match(old.assets.find(x => x.label === 'Product shown').value, /plain background removed/);
});

test('approval states: not approved, approved by X at T (signed), files changed since approval, unreadable', () => {
  assert.equal(approvalState(null).state, 'none'); assert.equal(approvalState(null).title, 'Not approved');
  const ok = approvalState({ approved: true, approvedAt: '2026-12-07T21:04:05.123Z', approvedBy: 'Vaughn', files: 8, intact: true, changed: [], signed: true });
  assert.equal(ok.state, 'approved'); assert.match(ok.detail, /Approved by Vaughn at 2026-12-07 21:04:05 UTC/); assert.match(ok.detail, /signature checks out/);
  const ch = approvalState({ approved: true, approvedAt: '2026-12-07T21:04:05Z', approvedBy: 'Vaughn', files: 8, intact: false, changed: ['t-16x9.mp4'], signed: true });
  assert.equal(ch.state, 'changed'); assert.deepEqual(ch.changed, ['t-16x9.mp4']); assert.match(ch.detail, /1 file changed/);
  assert.equal(approvalState({ approved: false, error: 'bad json' }).state, 'error');
  assert.equal(reviewModel({ ...commercial, approval: { approved: true, approvedAt: 'x', approvedBy: 'A', intact: true, changed: [], signed: false } }).approval.state, 'approved');
});

test('review model: a song release groups its sound and its 9:16 videos; other files are listed; reviewable jobs are commercials and releases', () => {
  const rel = { kind: 'release', title: 'Forest Whispers', job: 'make-rel00001', ok: false, problems: ['mp3 true peak −0.9'], notes: [], files: [
    { name: 'release.wav', kind: 'audio', role: 'master (24-bit WAV)', seconds: 114, measured: { integrated: -14, truePeak: -1.7, lra: 4.6 } },
    { name: 'release-15s-9x16.mp4', kind: 'video', role: '15 s cut-down video', shape: '9:16', seconds: 15, measured: { integrated: -14, truePeak: -2 }, cutdown: true },
    { name: 'clearance.json', kind: 'data', role: 'clearance (signed)' } ], captionsPreview: {}, approval: null };
  const m = reviewModel(rel);
  assert.deepEqual(m.groups.map(g => g.key), ['9:16', 'audio', 'other']);
  assert.equal(m.groups[2].files[0].player, 'link');
  assert.equal(m.ok, false); assert.equal(m.kindLabel, 'Song release');
  assert.equal(m.groups[0].files[0].url, '/api/studio/create/make-rel00001/files/release-15s-9x16.mp4', 'URL built from the job when the route gave none');
  assert.equal(playerOf({ name: 'x.m4a' }), 'audio');
  assert.deepEqual(reviewableJobs([{ id: 'make-aaaa1111', style: 'commercial', status: 'completed', request: 'a spot' }, { id: 'make-bbbb2222', style: 'flat', request: 'a film' }, { id: 'make-cccc3333', style: 'release', title: 'Song', status: 'failed' }, { id: 'look-1', style: 'commercial' }]).map(j => j.id), ['make-aaaa1111', 'make-cccc3333']);
});

test('review model (R6): a release\'s stems get their own group with download links, shown but not judged against −14 LUFS', () => {
  const stem = (n, I, tp) => ({ name: `two-wheels-stem-${n}.wav`, kind: 'audio', role: `stem: ${n} (32-bit float WAV)`, stem: n, seconds: 180.5, measured: { integrated: I, truePeak: tp } });
  const rel = { kind: 'release', title: 'Two Wheels', job: 'make-rel00002', ok: true, problems: [], notes: [], files: [
    { name: 'two-wheels.wav', kind: 'audio', role: 'master (24-bit WAV)', seconds: 180.5, measured: { integrated: -14, truePeak: -1.6 } },
    stem('vocals', -19.2, -4.1), stem('drums', -20.5, -3.3), stem('bass', -22.8, -7.9), stem('other', -18.9, 0.4),
    { name: 'two-wheels-instrumental.wav', kind: 'audio', role: 'instrumental (all but the vocals, 32-bit float WAV)', stem: 'instrumental', seconds: 180.5, measured: { integrated: -15.1, truePeak: -2 } }], captionsPreview: {}, approval: null };
  const m = reviewModel(rel);
  assert.deepEqual(m.groups.map(g => g.key), ['stems', 'audio']);
  const g = m.groups[0];
  assert.equal(g.stems, true);
  assert.deepEqual(g.files.map(f => f.stem), ['vocals', 'drums', 'bass', 'other', 'instrumental']);
  for (const f of g.files) { assert.equal(f.lufsOk, null, `${f.name}: loudness is not judged`); assert.match(f.url, /^\/api\/studio\/create\/make-rel00002\/files\/two-wheels-/); }
  assert.equal(g.files[0].peakOk, true); assert.equal(g.files[3].peakOk, false, 'a stem over 0 dBTP is flagged'); assert.equal(g.files[3].ok, false);
  assert.deepEqual(m.summary.offTarget, ['two-wheels-stem-other.wav']); assert.equal(m.summary.measured, 1); assert.equal(m.summary.stems, 5);
});

test('review model (R9): six stems (htdemucs_6s — guitar and piano) in the stems group, named in its label; the fallback text names every subtracted stem', () => {
  const names = ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other'];
  const stem = n => ({ name: `ps-stem-${n}.wav`, kind: 'audio', role: n === 'other' ? 'stem: other (FALLBACK: mix − vocals − drums − bass − guitar − piano; 32-bit float WAV)' : `stem: ${n} (32-bit float WAV)`, stem: n, seconds: 144.5, measured: { integrated: -20, truePeak: -3 } });
  const rel = { kind: 'release', title: 'Paper Satellites', job: 'make-rel00006', ok: true, problems: [], notes: [], files: [...names.map(stem), { name: 'ps-instrumental.wav', kind: 'audio', role: 'instrumental (all but the vocals, 32-bit float WAV)', stem: 'instrumental', seconds: 144.5, measured: { integrated: -15, truePeak: -2 } }],
    stems: { separation: { model: 'htdemucs_6s', stems: names, shifts: 2, rawResidualDb: -22.6, rawLimitDb: -30, rawOk: false } }, captionsPreview: {}, approval: null };
  const m = reviewModel(rel), g = m.groups.find(x => x.key === 'stems');
  assert.deepEqual(g.files.map(f => f.stem), [...names, 'instrumental']);
  assert.equal(g.count, 6);
  assert.match(g.label, /htdemucs_6s: vocals, drums, bass, guitar, piano, other; the instrumental/);
  assert.match(m.stems.text, /own six stems sum back to the master with [−-]22\.6 dB/);
  assert.match(m.stems.text, /fallback mix − vocals − drums − bass − guitar − piano/);
  assert.equal(m.stems.fallback, true); assert.equal(m.summary.stems, 7);
});
