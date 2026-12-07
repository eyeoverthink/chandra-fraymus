import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  buildFmp1CartridgeBroadcast,
  compileLivingLessonCapsule,
  inspectAndRunLivingLessonCapsule,
} from '../server/media/living-lesson-exporter.js';
import { decodeAcousticBurst, encodeAcousticBurst } from '../server/media/acoustic-modem.js';

const FRAYMUS_ROOT = path.resolve(process.cwd(), '..', 'fraymus-os');
const wasmDspYin = await import(pathToFileURL(path.join(FRAYMUS_ROOT, 'engines/media/wasmAudioDsp.js')).href);
const lessonYin = await import(pathToFileURL(path.join(FRAYMUS_ROOT, 'engines/media/lessonCompiler.js')).href);
const airlockYin = await import(pathToFileURL(path.join(FRAYMUS_ROOT, 'engines/media/mirrorAirlock.js')).href);

const SAMPLE_NOMAD_MD = `# Emergency Water Treatment (Ready.gov)
1. Filter cloudy water through clean cloth or coffee filter before disinfecting.
2. Bring clear water to a rolling boil for at least 1 full minute (3 minutes above 6,500 ft).
3. If boiling is impossible, add 8 drops of unscented 6% bleach per gallon of clear water.
4. Stir thoroughly and let the treated water stand undisturbed for 30 minutes.
5. Verify a slight chlorine odor remains; if absent, repeat the dose and wait 15 more minutes.
6. Store disinfected water in sanitized food-grade containers sealed tightly.
7. Label containers with treatment date and keep out of direct sunlight.
8. Rotate stored field supply every 6 months when resting in base camp.
9. Record batch SHA-256 verification log in offline studio ledger.`;

test('Phase 4.1: Yang Living Lesson .wasm Dead-Drop Capsule + Embedded WASM Beat Timer + FMP/1 LAN Broadcast', () => {
  const cap = compileLivingLessonCapsule({
    title: 'Emergency Water Treatment',
    cite: 'Ready.gov / NOMAD Offline',
    markdownText: SAMPLE_NOMAD_MD,
    bpm: 120,
  });
  assert.equal(cap.ok, true);
  assert.equal(cap.protocol, 'FRYM-LESSON/1');
  // At 120 BPM, each 4-beat slot is 2000ms -> Slot 5 starts at (5-1)*2000 = 8000ms!
  assert.equal(cap.slot_5_start_ms, 8000);
  assert.ok(cap.svg_bytes > 500);

  const inspected = inspectAndRunLivingLessonCapsule(cap.wasm, {
    slot: 9,
    bpm: 120,
    expectedPublicKeyPem: cap.public_key_pem,
  });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.slot_count, 9);
  assert.equal(inspected.has_svg_manual, true);
  assert.equal(inspected.wasm_beat_start_ms, 16000);

  const fmp = buildFmp1CartridgeBroadcast({
    wasmSha256: cap.wasm_sha256,
    filename: cap.meta.filename,
    kind: cap.meta.kind,
    fxId: cap.fx_id,
    bytes: cap.bytes,
    title: cap.title,
  });
  assert.equal(fmp.protocol, 'FMP/1');
  assert.equal(fmp.type, 'CARTRIDGE_ANNOUNCE');
  assert.equal(fmp.sha256, cap.wasm_sha256);
});

test('Phase 4.2: Yin Offline Living Lesson Compiler -> Cross-Verified by Yang Air-Gapped Inspector', () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'yin-lesson-'));
  try {
    const out = lessonYin.compileOfflineLivingLessonCore({
      workspaceDir: tmpWs,
      title: 'Dipole Antenna Field Rig',
      cite: 'Local Markdown',
      markdownText: SAMPLE_NOMAD_MD,
      bpm: 100,
    });
    assert.equal(out.ok, true);
    assert.equal(out.slot_count, 9);
    assert.equal(out.slot_5_start_ms, 9600); // (5-1) * (240000 / 100) = 9600ms

    const wasmBytes = fs.readFileSync(path.join(tmpWs, out.rel_path));
    const yangInspect = inspectAndRunLivingLessonCapsule(wasmBytes, { slot: 5, bpm: 100 });
    assert.equal(yangInspect.ok, true);
    assert.equal(yangInspect.wasm_beat_start_ms, 9600);
    assert.equal(yangInspect.fx_id, out.fx_id);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('Phase 4.3: Cross-Repo Bell-202 FSK Acoustic Modem Round-Trip (Yin WAV -> Yang Decode & Yang WAV -> Yin Decode)', () => {
  const yinInvite = JSON.stringify({ pair: 'YY-9A7C2F10', fx: 'FX-YIN-STUDIO', ts: 1796624000 });
  // Yin encodes Walkie-Talkie invite into playable 48kHz RIFF WAVE audio -> Yang demodulates!
  const yinEncoded = wasmDspYin.encodeSonicPacketToPcm(yinInvite);
  assert.equal(yinEncoded.ok, true);
  assert.equal(yinEncoded.wav.subarray(0, 4).toString('ascii'), 'RIFF');

  const yangDecoded = decodeAcousticBurst(yinEncoded.wav);
  assert.equal(yangDecoded.ok, true);
  assert.equal(yangDecoded.text, yinInvite);
  assert.equal(yangDecoded.crc16_hex, yinEncoded.crc16_hex);

  // Yang encodes NOMAD survival recipe into playable 48kHz RIFF WAVE audio -> Yin demodulates!
  const nomadRecipe = 'NOMAD:8_drops_6pct_bleach_per_gallon_wait_30m|dipole=142.65/f';
  const yangEncoded = encodeAcousticBurst(nomadRecipe);
  assert.equal(yangEncoded.ok, true);

  const yinDecoded = wasmDspYin.decodeSonicPacketFromPcm(yangEncoded.wav);
  assert.equal(yinDecoded.ok, true);
  assert.equal(yinDecoded.text, nomadRecipe);
  assert.equal(yinDecoded.crc16_hex, yangEncoded.crc16_hex);
});

test('Phase 4.4: Looking-Glass Mirror Airlock Mandatory Secret & PII Scrubbing', () => {
  const leaky = [
    'Contact operator at alice@studio.local',
    'API key sk-live-9876543210abcdefghijklmnop and token ghp_1234567890abcdefghijklmnopqrstuv',
    'Header: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    'Safe creative note: 35mm anamorphic rain scene.',
  ].join('\n');

  const scrubbed = airlockYin.scrubThroughMirrorAirlockCore({ text: leaky, direction: 'portal_to_studio' });
  assert.equal(scrubbed.ok, true);
  assert.equal(scrubbed.scrubbed, true);
  assert.ok(scrubbed.scrubbed_count >= 4);
  assert.ok(!scrubbed.clean_text.includes('sk-live-'));
  assert.ok(!scrubbed.clean_text.includes('ghp_123456'));
  assert.ok(!scrubbed.clean_text.includes('alice@studio.local'));
  assert.ok(scrubbed.clean_text.includes('35mm anamorphic rain scene'));
});
