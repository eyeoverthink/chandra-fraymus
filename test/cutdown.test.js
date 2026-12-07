// Musical cut-downs (audit 2026-12-07, client 6): exactly 15.000 / 30.000 s, starting at the loudest section of a
// track with a quiet intro, cut on the beat of a synthetic click track, mastered. Synthetic audio only (CPU).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, REAL_DATA_DIR } from '../server/config.js';
import { makeCutdowns, beatGrid, planCutdown, snapToOnset, decodeSong, wavF32 } from '../server/media/cutdown.js';
import { MUSIC_MASTER } from '../server/media/loudness.js';
import { STEP_KINDS, validateChain } from '../server/media/make-chains.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;
const scratch = name => { assert.notEqual(DATA_DIR, REAL_DATA_DIR); const d = join(DATA_DIR, `cutdown-${name}-${Date.now()}`); mkdirSync(d, { recursive: true }); return d; };
const R = 48000, BPM = 120, BEAT = 60 / BPM, FIRST = 0.25;   // the first click at 0.25 s, then every 0.5 s

/** 64 s, 120 BPM: quiet intro 0–16 s, LOUD 16.25–40.25 s, medium to 56.25 s, quiet outro to 64 s. Clicks on every beat, accented on the bar. */
function clickSong() {
  const n = 64 * R, x = new Float32Array(n * 2);
  const level = t => (t < 16.25 ? 0.03 : t < 40.25 ? 0.3 : t < 56.25 ? 0.1 : 0.03);
  for (let i = 0; i < n; i++) {
    const t = i / R, a = level(t);
    let v = a * 0.6 * (Math.sin(2 * Math.PI * 110 * t) + 0.5 * Math.sin(2 * Math.PI * 165 * t));
    const k = Math.floor((t - FIRST) / BEAT), dt = t - FIRST - k * BEAT;
    if (k >= 0 && dt < 0.06) v += Math.min(0.9, a * (k % 4 === 0 ? 2.6 : 1.6)) * Math.exp(-dt / 0.008) * Math.sin(2 * Math.PI * (k % 4 === 0 ? 900 : 1500) * dt);
    x[2 * i] = v; x[2 * i + 1] = v;
  }
  return x;
}
const clicks = Array.from({ length: 128 }, (_, k) => FIRST + k * BEAT);
const nearClick = t => Math.min(...clicks.map(c => Math.abs(c - t)));

test('beat grid and cut plan on a click track: tempo, downbeats on clicks, loudest section first', () => {
  const st = clickSong(), mono = new Float32Array(st.length / 2); for (let i = 0; i < mono.length; i++) mono[i] = st[2 * i];
  const g = beatGrid(mono, R);   // tempo measured, not given
  assert.ok(Math.abs(g.bpm - BPM) / BPM < 0.03, `measured ${g.bpm} BPM`);
  const downs = g.downbeats.map(t => snapToOnset(mono, R, t));
  for (const d of downs.slice(0, 20)) assert.ok(nearClick(d) < 0.005, `downbeat ${d} is ${nearClick(d)} s from a click`);
  const energy = downs.slice(0, -1).map((t, i) => { let s = 0; const a = Math.round(t * R), z = Math.round(downs[i + 1] * R); for (let k = a; k < z; k++) s += mono[k] ** 2; return 10 * Math.log10(s / (z - a)); });
  const p = planCutdown({ downbeats: downs, bar: g.bar, energy, seconds: 64, target: 15 });
  assert.ok(Math.abs(p.start - 16.25) < 0.01, `starts at ${p.start}, the loud section starts at 16.25`);
  assert.ok(p.tail && p.tail.to <= 64, 'ends with the song\'s own ending');
});

test('cut-downs: exactly 15.000 and 30.000 s, start at the loud section, joins on the beat, −14 ±1 LUFS under the ceiling', { skip: !hasFfmpeg && 'no ffmpeg' }, async () => {
  const dir = scratch('click');
  try {
    const src = join(dir, 'song.wav');
    writeFileSync(src, wavF32(clickSong(), R, 2));
    const r = await makeCutdowns(src, dir, { base: 'song', sfx: true });
    assert.equal(r.cuts.length, 2);
    for (const c of r.cuts) {
      console.log(`[cutdown] ${c.seconds}s: wav ${c.lengths.wav} s, aac ${c.lengths.aac} s; start ${c.edit.start} s (bpm ${c.grid.bpm} ${c.grid.tempoFrom}), tail ${JSON.stringify(c.edit.tail)}, joins ${c.edit.joins}; ` +
        `wav ${c.loudness.wav.integrated} LUFS TP ${c.loudness.wav.truePeak}, aac ${c.loudness.aac.integrated} LUFS TP ${c.loudness.aac.truePeak}; sfx ${c.sfx.map(s => `${s.name}@${s.at}`).join(' ')}`);
      assert.equal(c.ok, true, c.problems.join('; '));
      assert.equal(c.lengths.wav, c.seconds, 'WAV is the exact sample count');
      assert.ok(Math.abs(c.lengths.aac - c.seconds) <= 0.005, `AAC ${c.lengths.aac} s`);
      assert.ok(c.edit.start >= 16.2 && c.edit.start <= 16.3, `starts at ${c.edit.start} (the loud section, not the intro)`);
      assert.ok(nearClick(c.edit.start) < 0.005, 'the cut starts on a click');
      if (c.edit.tail) assert.ok(nearClick(c.edit.tail.from) < 0.005, `the join lands on a click (${c.edit.tail.from})`);
      for (const k of ['wav', 'aac']) {
        assert.ok(Math.abs(c.loudness[k].integrated - MUSIC_MASTER.I) <= 1, `${k} ${c.loudness[k].integrated}`);
        assert.ok(c.loudness[k].truePeak <= MUSIC_MASTER.TP, `${k} TP ${c.loudness[k].truePeak}`);
      }
      // in the delivered file, a transient sits on the first downbeat and on every join
      const out = (await decodeSong(join(dir, c.files.wav))).mono;
      for (const t of [c.edit.firstDownbeatAt, ...c.edit.joins]) {
        const found = snapToOnset(out, R, t, 0.03);
        assert.ok(Math.abs(found - t) < 0.006, `onset at ${found}, expected ${t}`);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('make chains have a cutdown step that needs a song and gives audio', () => {
  assert.equal(STEP_KINDS.cutdown.needs, 'audio');
  assert.equal(STEP_KINDS.cutdown.gives, 'audio');
  assert.equal(validateChain({ steps: [{ kind: 'music', prompt: 'a bright pop hook' }, { kind: 'cutdown' }] }).ok, true);
  assert.equal(validateChain({ steps: [{ kind: 'cutdown' }] }).ok, false);
});
