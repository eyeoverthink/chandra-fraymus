// A speech-like test signal: syllables of a glottal pulse train (pitch gliding 95–190 Hz) through three formant
// resonators, with noise bursts for consonants, uneven syllable levels and short pauses — so its crest factor is like
// a real voice (≥ 15 dB), not like the sine tones the flat tests used to voice their lines with. Those sines had a
// 3 dB crest factor and never exercised the limiter path; a real SAPI voice did, and every film landed at −16.3 LUFS.
// Deterministic (seeded). Pure.
const VOWELS = [[730, 1090, 2440], [270, 2290, 3010], [300, 870, 2240], [530, 1840, 2480], [640, 1190, 2390], [490, 1350, 1690]];

function rng(seed) { let a = (seed >>> 0) || 1; return () => { a ^= a << 13; a >>>= 0; a ^= a >> 17; a ^= a << 5; a >>>= 0; return a / 4294967296; }; }

/** Two-pole resonator coefficients at `f` Hz, bandwidth `bw` Hz. */
const reso = (f, bw, rate) => { const r = Math.exp(-Math.PI * bw / rate), c = 2 * r * Math.cos(2 * Math.PI * f / rate); return { a1: c, a2: -r * r, g: (1 - r) * 2 }; };

/** `seconds` of speech-like sound at `rate`, peak 0.89 (as the flat soundtrack normalises the voice). Float32Array. */
export function speechLike(seconds, { rate = 24000, seed = 1 } = {}) {
  const n = Math.round(seconds * rate), out = new Float32Array(n), R = rng(seed);
  let i = Math.round(0.05 * rate), phase = 0;
  while (i < n - rate * 0.1) {
    const syl = Math.round((0.12 + R() * 0.16) * rate), vowel = VOWELS[Math.floor(R() * VOWELS.length)], level = 0.25 + R() * 0.75, f0 = 95 + R() * 95;
    const fs = vowel.map((f, k) => reso(f, [80, 110, 160][k], rate)), st = vowel.map(() => [0, 0]);
    const cons = R() < 0.55 ? Math.round((0.02 + R() * 0.05) * rate) : 0;
    for (let k = 0; k < syl && i + k < n; k++) {
      const u = k / syl, env = Math.sin(Math.PI * Math.min(1, u * 1.15)) ** 1.5;
      phase += (f0 * (1 + 0.15 * Math.sin(Math.PI * u))) / rate;
      let x = 0;
      if (phase >= 1) { phase -= 1; x = 1; }                                   // a glottal pulse
      if (k < cons) x += (R() * 2 - 1) * 0.6;                                  // a consonant burst
      let y = 0;
      fs.forEach((c, j) => { const v = c.g * x + c.a1 * st[j][0] + c.a2 * st[j][1]; st[j][1] = st[j][0]; st[j][0] = v; y += v * [1, 0.6, 0.3][j]; });
      out[i + k] = y * env * level;
    }
    i += syl + Math.round((R() < 0.2 ? 0.18 + R() * 0.2 : 0.02 + R() * 0.05) * rate);
  }
  let peak = 0; for (const v of out) peak = Math.max(peak, Math.abs(v));
  if (peak > 0) for (let k = 0; k < n; k++) out[k] *= 0.89 / peak;
  return out;
}

/** Crest factor (peak over RMS) in dB, over the samples that are not silence. */
export function crestDb(x) {
  let peak = 0, s = 0, m = 0;
  for (const v of x) { const a = Math.abs(v); if (a > 1e-4) { s += v * v; m++; } peak = Math.max(peak, a); }
  return 20 * Math.log10(peak / Math.sqrt(s / Math.max(1, m)));
}
