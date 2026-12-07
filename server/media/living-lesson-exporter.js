// Chandra (Yang) — Air-Gapped "Living Lesson" Field-Kit Compiler & FMP/1 Mesh Broadcaster
// Compiles any offline Project NOMAD / Kolibri / Markdown survival or technical article into ONE
// self-contained, Ed25519-signed executable `.wasm` Dead-Drop Capsule containing:
//   - Zero-import executable WASM 1.0 beat-timer (`eval(slot, bpm) -> start_ms`)
//   - `fraymus.source` (verbatim reference + SHA-256 citation anchor)
//   - `fraymus.scene`  (9-square storyboard beats + 3D Block-Proxy camera/actor notes)
//   - `fraymus.svg`    (offline printable SVG 9-square visual field card)
//   - `fraymus.baseline` (Ed25519 signature)

import crypto from 'node:crypto';
import {
  buildCartridgeV2,
  generateCartridgeIdentity,
  verifyCartridgeV2,
} from '../fraymus/encoding/wasm.js';
import { compileFormulaToWasm, runWasmSkillZeroImport } from '../intelligence/wasm-skill-runner.js';

function sha256Hex(strOrBuf) {
  return crypto.createHash('sha256').update(strOrBuf).digest('hex');
}

function escapeXml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function extractNineBeats(title, markdownText) {
  const rawLines = String(markdownText || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*|^[-*]\s*|^\d+[.)]\s*/, '').trim())
    .filter((l) => l.length >= 12);

  const sentences = rawLines.length >= 9
    ? rawLines
    : String(markdownText || '')
        .replace(/\s+/g, ' ')
        .split(/(?<=[.!?])\s+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 10);

  const camMoves = [
    'establishing_overhead',
    'slow_dolly_in',
    'macro_insert',
    'medium_two_shot',
    'handheld_check',
    'rack_focus_detail',
    'low_angle_hero',
    'pan_reveal',
    'pull_back_verification',
  ];

  const beats = [];
  for (let i = 0; i < 9; i++) {
    const text = sentences[i] || `${title} — Step ${i + 1}: verify safety and confirm checklist state.`;
    beats.push({
      slot: i + 1,
      title: `Step ${i + 1}`,
      summary: text.slice(0, 160),
      camera_move: camMoves[i],
      duration_beats: 4,
    });
  }
  return beats;
}

function renderFieldManualSvg(title, cite, beats, sourceSha) {
  const cells = beats
    .map((b, idx) => {
      const col = idx % 3;
      const row = Math.floor(idx / 3);
      const x = 24 + col * 292;
      const y = 96 + row * 168;
      const line1 = escapeXml(b.summary.slice(0, 36));
      const line2 = escapeXml(b.summary.slice(36, 72));
      const line3 = escapeXml(b.summary.slice(72, 108));
      return [
        `<rect x="${x}" y="${y}" width="276" height="152" rx="10" fill="#131926" stroke="#2c3a52" stroke-width="1.5"/>`,
        `<text x="${x + 14}" y="${y + 26}" fill="#f59e0b" font-family="monospace" font-size="13" font-weight="bold">SLOT ${b.slot} · ${escapeXml(b.camera_move)}</text>`,
        `<text x="${x + 14}" y="${y + 56}" fill="#e2e8f0" font-family="sans-serif" font-size="12">${line1}</text>`,
        `<text x="${x + 14}" y="${y + 76}" fill="#cbd5e1" font-family="sans-serif" font-size="12">${line2}</text>`,
        `<text x="${x + 14}" y="${y + 96}" fill="#94a3b8" font-family="sans-serif" font-size="12">${line3}</text>`,
        `<text x="${x + 14}" y="${y + 136}" fill="#06b6d4" font-family="monospace" font-size="10">BEAT ${(b.slot - 1) * 4 + 1}..${b.slot * 4}</text>`,
      ].join('');
    })
    .join('\n  ');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="912" height="624" viewBox="0 0 912 624">
  <rect width="912" height="624" fill="#0b0e14"/>
  <rect x="16" y="16" width="880" height="64" rx="10" fill="#111827" stroke="#f59e0b" stroke-width="1.5"/>
  <text x="32" y="44" fill="#f8fafc" font-family="sans-serif" font-size="20" font-weight="bold">${escapeXml(title)}</text>
  <text x="32" y="66" fill="#06b6d4" font-family="monospace" font-size="11">NOMAD SOURCE: ${escapeXml(cite)} · SHA256:${sourceSha.slice(0, 16)}</text>
  ${cells}
</svg>`;
}

/**
 * Compile any offline NOMAD / Markdown article into an executable, Ed25519-signed Living Lesson `.wasm` Capsule.
 */
export function compileLivingLessonCapsule({
  title = 'Offline Field Lesson',
  cite = 'Project NOMAD',
  markdownText = '',
  bpm = 120,
  identity = null,
} = {}) {
  const cleanText = String(markdownText || '').trim();
  if (cleanText.length < 20) throw new Error('Lesson markdownText must be at least 20 characters.');
  const safeBpm = Math.max(40, Math.min(240, Number(bpm) || 120));
  const sourceSha = sha256Hex(cleanText);
  const beats = extractNineBeats(title, cleanText);
  const svg = renderFieldManualSvg(title, cite, beats, sourceSha);

  // Compile real zero-import WebAssembly 1.0 beat-timer: eval(slot, bpm) -> start_ms of 4-beat bar!
  const beatTimerWasm = compileFormulaToWasm('(slot - 1) * (240000 / bpm)', ['slot', 'bpm']);

  const sourceSec = {
    protocol: 'FRYM-LESSON/1',
    title: String(title),
    cite: String(cite),
    source_sha256: sourceSha,
    bpm: safeBpm,
    text: cleanText,
  };
  const sceneSec = {
    protocol: 'FRYM-STORYBOARD-9/1',
    title: String(title),
    bpm: safeBpm,
    slots: beats,
  };

  const slug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'lesson';
  const built = buildCartridgeV2({
    dataBytes: Buffer.from(JSON.stringify(sceneSec, null, 2), 'utf8'),
    filename: `${slug}.lesson.wasm`,
    kind: 'living-lesson-capsule',
    declaredActions: ['offline_lesson_playback', 'wasm_beat_timer'],
    note: `Living Lesson Capsule: ${title} (${cite})`,
    codeModuleBytes: beatTimerWasm,
    extraSections: {
      'fraymus.source': sourceSec,
      'fraymus.scene': sceneSec,
      'fraymus.svg': Buffer.from(svg, 'utf8'),
    },
    identity: identity || generateCartridgeIdentity('chandra-nomad-lessons'),
  });

  // Verify embedded beat timer runs cleanly at slot=5
  const probeSlot5 = runWasmSkillZeroImport(built.wasm, 'eval', [5, safeBpm]);

  return {
    ok: true,
    protocol: 'FRYM-LESSON/1',
    title,
    cite,
    bpm: safeBpm,
    source_sha256: sourceSha,
    slot_5_start_ms: probeSlot5.value,
    svg_bytes: Buffer.byteLength(svg, 'utf8'),
    ...built,
  };
}

/**
 * Inspect, cryptographically verify, and execute a Living Lesson `.wasm` Capsule air-gapped.
 */
export function inspectAndRunLivingLessonCapsule(wasmBuf, { slot = 1, bpm = 120, expectedPublicKeyPem = '' } = {}) {
  const verified = verifyCartridgeV2(wasmBuf, {
    expectedPublicKeyPem,
    allowUntrustedSigner: !expectedPublicKeyPem,
  });
  if (!verified.ok) return { ok: false, error: verified.error || 'Invalid Living Lesson capsule.' };
  const timer = runWasmSkillZeroImport(wasmBuf, 'eval', [Number(slot) || 1, Number(bpm) || 120]);
  return {
    ok: true,
    fx_id: verified.fx_id,
    title: verified.extra_sections['fraymus.source']?.title || verified.meta?.filename,
    cite: verified.extra_sections['fraymus.source']?.cite || null,
    slot_count: verified.extra_sections['fraymus.scene']?.slots?.length || 0,
    has_svg_manual: Boolean(verified.extra_sections['fraymus.svg']),
    wasm_beat_start_ms: timer.value,
    wasm_exec_ms: timer.elapsed_ms,
    relay_hops: verified.relay_hops,
  };
}

/**
 * Build a compact FMP/1 LAN Pi Mesh broadcast announcement for a signed `.wasm` cartridge.
 */
export function buildFmp1CartridgeBroadcast({ wasmSha256, filename, kind, fxId, bytes, title = '' } = {}) {
  return {
    protocol: 'FMP/1',
    type: 'CARTRIDGE_ANNOUNCE',
    ts: Date.now(),
    fx_id: String(fxId || ''),
    filename: String(filename || 'cartridge.wasm'),
    kind: String(kind || 'living-lesson-capsule'),
    title: String(title || filename || ''),
    bytes: Number(bytes || 0),
    sha256: String(wasmSha256 || ''),
  };
}
