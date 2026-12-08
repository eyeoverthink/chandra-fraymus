// A known multitrack for separation tests (R7 media audit, Vanta gap 2): four distinct sources made by ffmpeg —
// drums (kick, snare, hats), bass (a sine-and-octave line on a 4-bar progression), other (plucked piano-like chords)
// and vocals (a vibrato saw voice through three vowel formants, sung in phrases) — at 120 BPM, 44.1 kHz stereo float,
// and their plain sum (the mix). Deterministic: ffmpeg's aevalsrc with fixed expressions (the noise is seeded).
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const RATE = 44100;
// the bar (2 s at 120 BPM) picks the chord: I – vi – IV – V in A
const BAR = 'mod(floor(t/2),4)';
const pick = (a, b, c, d) => `if(eq(${BAR},0),${a},if(eq(${BAR},1),${b},if(eq(${BAR},2),${c},${d})))`;
const SOURCES = {
  // kick on every beat (pitch drop 135→45 Hz), snare noise on 2 and 4, closed hats on the eighths
  drums: { expr: '0.75*sin(2*PI*(45*mod(t,0.5)+3*(1-exp(-30*mod(t,0.5)))))*exp(-9*mod(t,0.5))+0.35*(random(0)*2-1)*exp(-22*mod(t+0.5,1))+0.10*(random(1)*2-1)*exp(-90*mod(t,0.25))' },
  // a bass line: root on the beat, its octave softly, a per-note decay
  bass: { expr: `(0.42*sin(2*PI*${pick(55, 46.25, 36.71, 41.2)}*t)+0.12*sin(4*PI*${pick(55, 46.25, 36.71, 41.2)}*t))*(0.55+0.45*exp(-5*mod(t,0.5)))` },
  // plucked chords (fundamental and two partials of each note), struck on every half bar
  other: { expr: ['A', 'B', 'C'].map((_, k) => { const f = [pick(440, 369.99, 293.66, 329.63), pick(554.37, 440, 369.99, 415.3), pick(659.25, 554.37, 440, 493.88)][k];
    return `0.07*(sin(2*PI*${f}*t)+0.4*sin(4*PI*${f}*t)+0.15*sin(6*PI*${f}*t))*exp(-3.5*mod(t,1))`; }).join('+') },
  // a sung line: a saw at a melody pitch with 5.5 Hz vibrato, in 3.5 s phrases with 0.5 s breaths, one syllable a beat
  vocals: { expr: `0.5*(2*mod(${pick(220, 246.94, 261.63, 293.66)}*(t+0.0025*sin(2*PI*5.5*t)/1),1)-1)*pow(sin(PI*mod(t,0.5)/0.5),0.6)*lt(mod(t,4),3.5)`,
    filter: 'highpass=f=120,equalizer=f=700:t=q:w=1.5:g=12,equalizer=f=1150:t=q:w=1.8:g=9,equalizer=f=2600:t=q:w=2:g=7,lowpass=f=4500,volume=0.25' },
};

const ff = args => { const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { windowsHide: true, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`ffmpeg: ${String(r.stderr).slice(-400)}`); };

/** Write the four sources and their sum into `dir`: { vocals, drums, bass, other, mix } (paths, float WAVs). */
export async function multitrackSources(dir, { seconds = 20 } = {}) {
  const out = {};
  for (const [name, s] of Object.entries(SOURCES)) {
    const file = join(dir, `src-${name}.wav`);
    ff(['-f', 'lavfi', '-i', `aevalsrc=exprs='${s.expr}':s=${RATE}:d=${seconds}`, '-af', `${s.filter ? `${s.filter},` : ''}aformat=channel_layouts=stereo`, '-ac', '2', '-c:a', 'pcm_f32le', file]);
    out[name] = file;
  }
  out.mix = join(dir, 'mix.wav');
  ff(['-i', out.vocals, '-i', out.drums, '-i', out.bass, '-i', out.other, '-filter_complex', '[0:a][1:a][2:a][3:a]amix=inputs=4:normalize=0[m]', '-map', '[m]', '-c:a', 'pcm_f32le', out.mix]);
  return out;
}
