// Chandra (Yang) — Yin ↔ Yang Sovereign Bridge REST Routes
// Phase 1: Dissolving Walkie-Talkie (PTT-MCP), Sovereign `.wasm` Cartridge v2 + Multi-Studio Relay Chain,
//          and Zero-Import Tier-W `FRYM-SKILL/1` Compiler & Cross-Signer T5 Verifier.

import {
  buildCartridgeV2,
  cosignRelayCartridge,
  generateCartridgeIdentity,
  verifyCartridgeV2,
} from './fraymus/encoding/wasm.js';
import {
  dialWalkieCartridge,
  dissolveYangSession,
  generateYangEphemeralKeys,
  inspectWalkieCartridge,
  listYangWalkieSessions,
  sendWalkieTurn,
} from './mcp/walkie-client.js';
import {
  exportAdoptedSkillToWasm,
  importAndVerifyWasmSkill,
  runWasmSkillZeroImport,
} from './intelligence/wasm-skill-runner.js';
import { createFraymusOsBridge, STUDIO_FILM_CREW_PRESET } from './fleet/fraymus-os-mcp.js';
import { verifyYinSvaEr1Receipt } from './fleet/yin-receipt-verifier.js';
import { verifyClaimedResponse } from './media/epistemic-grounder.js';
import { EpistemicWorldMemory } from './intelligence/world-memory.js';
import { runCegarSpatialRepair, solveChallengeWasm } from './intelligence/t3-t5-foundry-client.js';
import {
  buildFmp1CartridgeBroadcast,
  compileLivingLessonCapsule,
  inspectAndRunLivingLessonCapsule,
} from './media/living-lesson-exporter.js';
import { decodeAcousticBurst, encodeAcousticBurst } from './media/acoustic-modem.js';

let cachedChandraIdentity = null;
function getChandraIdentity() {
  if (!cachedChandraIdentity) {
    cachedChandraIdentity = generateCartridgeIdentity('chandra-yang');
  }
  return cachedChandraIdentity;
}

function decodeBase64Wasm(b64) {
  if (!b64 || typeof b64 !== 'string') throw new Error('wasm_base64 string is required.');
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

export function installYangYinRoutes(app) {
  const wrap = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

  // ── Identity & Health ──
  app.get('/api/yang/identity', wrap((_req, res) => {
    const id = getChandraIdentity();
    res.json({ ok: true, role: 'yang', fx_id: id.fx_id, public_key_hex: id.public_key_hex, public_key_pem: id.public_key_pem });
  }));

  // ── Dissolving Walkie-Talkie (PTT-MCP) ──
  app.get('/api/yang/walkie/sessions', wrap((_req, res) => {
    res.json(listYangWalkieSessions());
  }));

  app.post('/api/yang/walkie/ephemeral-keys', wrap((_req, res) => {
    const kp = generateYangEphemeralKeys();
    res.json({ ok: true, ...kp });
  }));

  app.post('/api/yang/walkie/inspect', wrap((req, res) => {
    const wasm = decodeBase64Wasm(req.body?.wasm_base64);
    const info = inspectWalkieCartridge(wasm, { expectedStudioPubPem: req.body?.expected_studio_pub_pem || '' });
    const { allowTurn: _fn, ...serializable } = info;
    res.json(serializable);
  }));

  app.post('/api/yang/walkie/dial', wrap((req, res) => {
    const wasm = decodeBase64Wasm(req.body?.wasm_base64);
    const out = dialWalkieCartridge({
      wasmBuf: wasm,
      yangPrivateBundle: req.body?.yang_private_bundle,
      yinEndpointUrl: req.body?.yin_endpoint_url || '',
      expectedStudioPubPem: req.body?.expected_studio_pub_pem || '',
    });
    res.json(out);
  }));

  app.post('/api/yang/walkie/turn', wrap(async (req, res, next) => {
    try {
      const out = await sendWalkieTurn({
        pairId: req.body?.pair_id,
        toolName: req.body?.tool || '',
        toolArgs: req.body?.arguments || {},
        docContent: req.body?.doc_content || '',
        docName: req.body?.doc_name || '',
      });
      res.json(out);
    } catch (e) {
      next(e);
    }
  }));

  app.post('/api/yang/walkie/dissolve', wrap((req, res) => {
    res.json(dissolveYangSession({ pairId: req.body?.pair_id, reason: req.body?.reason || 'yang_operator_dissolve' }));
  }));

  // ── Sovereign `.wasm` Cartridge v2 & Relay Chain ──
  app.post('/api/yang/wasm/build', wrap((req, res) => {
    const raw = req.body?.data_base64
      ? new Uint8Array(Buffer.from(req.body.data_base64, 'base64'))
      : Buffer.from(String(req.body?.data_text ?? ''), 'utf8');
    const built = buildCartridgeV2({
      dataBytes: raw,
      filename: req.body?.filename || 'chandra_artifact.json',
      kind: req.body?.kind || 'artifact',
      declaredActions: req.body?.declared_actions || [],
      note: req.body?.note || '',
      extraSections: req.body?.extra_sections || {},
      identity: getChandraIdentity(),
    });
    res.json({
      ok: true,
      wasm_base64: Buffer.from(built.wasm).toString('base64'),
      wasm_sha256: built.wasm_sha256,
      data_sha256: built.data_sha256,
      bytes: built.bytes,
      fx_id: built.fx_id,
      sections: built.sections,
    });
  }));

  app.post('/api/yang/wasm/verify', wrap((req, res) => {
    const wasm = decodeBase64Wasm(req.body?.wasm_base64);
    const verified = verifyCartridgeV2(wasm, {
      expectedPublicKeyPem: req.body?.expected_public_key_pem || '',
      allowUntrustedSigner: req.body?.allow_untrusted_signer !== false,
    });
    const { data_bytes, ...rest } = verified;
    res.json({ ...rest, data_bytes_length: data_bytes?.length || 0 });
  }));

  app.post('/api/yang/wasm/cosign', wrap((req, res) => {
    const wasm = decodeBase64Wasm(req.body?.wasm_base64);
    const out = cosignRelayCartridge(wasm, {
      identity: getChandraIdentity(),
      note: req.body?.note || 'chandra-yang counter-signature',
    });
    res.json({
      ok: true,
      wasm_base64: Buffer.from(out.wasm).toString('base64'),
      hop_count: out.hop_count,
      signer_fx_id: out.signer_fx_id,
      prev_wasm_sha256: out.prev_wasm_sha256,
      new_wasm_sha256: out.new_wasm_sha256,
    });
  }));

  // ── Tier-W Zero-Import `FRYM-SKILL/1` Compiler, Runner & T5 Importer ──
  app.post('/api/yang/skills/compile-wasm', wrap((req, res) => {
    const out = exportAdoptedSkillToWasm({
      name: req.body?.name || 'skill',
      frame: req.body?.frame || '',
      formula: req.body?.formula,
      params: req.body?.params || ['x'],
      examples: req.body?.examples || [],
      identity: getChandraIdentity(),
      note: req.body?.note || '',
    });
    res.json({
      ok: true,
      protocol: out.protocol,
      name: out.name,
      tier: out.tier,
      why: out.why,
      wasm_base64: Buffer.from(out.wasm).toString('base64'),
      wasm_sha256: out.wasm_sha256,
      bytes: out.bytes,
      fx_id: out.fx_id,
      sections: out.sections,
    });
  }));

  app.post('/api/yang/skills/import-wasm', wrap((req, res) => {
    const wasm = decodeBase64Wasm(req.body?.wasm_base64);
    const out = importAndVerifyWasmSkill(wasm, {
      expectedPublicKeyPem: req.body?.expected_public_key_pem || '',
      localFxId: getChandraIdentity().fx_id,
    });
    res.json(out);
  }));

  app.post('/api/yang/skills/run-wasm', wrap((req, res) => {
    const wasm = decodeBase64Wasm(req.body?.wasm_base64);
    const out = runWasmSkillZeroImport(wasm, req.body?.export_name || 'eval', req.body?.args || []);
    res.json(out);
  }));

  // ── Phase 2: Dual-Band Symphony, Studio Film Crew & Bilateral SVA-ER/1 Verifier ──
  const studioBridge = createFraymusOsBridge();

  app.get('/api/yang/studio/probe', wrap(async (_req, res) => {
    res.json(await studioBridge.probe());
  }));

  app.get('/api/yang/studio/film-crew', wrap((_req, res) => {
    res.json({ ok: true, preset: STUDIO_FILM_CREW_PRESET, online: studioBridge.online });
  }));

  app.post('/api/yang/receipts/verify-yin', wrap((req, res) => {
    res.json(
      verifyYinSvaEr1Receipt(req.body?.receipt, {
        expectedPublicKeyPem: req.body?.expected_public_key_pem || '',
        expectedDeliverableSha256: req.body?.expected_deliverable_sha256 || '',
      })
    );
  }));

  // ── Phase 3: Claim-Compiled Epistemic Grounder, CRDT World Memory & T3/T5 Foundry ──
  const worldMemory = new EpistemicWorldMemory({ identity: getChandraIdentity() });

  app.post('/api/yang/epistemic/verify', wrap((req, res) => {
    res.json(
      verifyClaimedResponse({
        sourceText: req.body?.source_text || '',
        cite: req.body?.cite || '',
        replyText: req.body?.reply_text || '',
      })
    );
  }));

  app.get('/api/yang/memory/atoms', wrap((_req, res) => {
    res.json({ ok: true, fx_id: worldMemory.identity.fx_id, atoms: worldMemory.snapshot() });
  }));

  app.post('/api/yang/memory/upsert', wrap((req, res) => {
    res.json({ ok: true, ...worldMemory.upsert(req.body || {}) });
  }));

  app.post('/api/yang/memory/export-wasm', wrap((req, res) => {
    const out = worldMemory.exportDeltaWasm({ minTier: req.body?.min_tier || 'T1', note: req.body?.note || '' });
    res.json({ ok: true, wasm_base64: Buffer.from(out.wasm).toString('base64'), wasm_sha256: out.wasm_sha256, bytes: out.bytes });
  }));

  app.post('/api/yang/memory/import-wasm', wrap((req, res) => {
    res.json(worldMemory.importDeltaWasm(decodeBase64Wasm(req.body?.wasm_base64), { expectedPublicKeyPem: req.body?.expected_public_key_pem || '' }));
  }));

  app.post('/api/yang/foundry/solve-wasm', wrap((req, res) => {
    const out = solveChallengeWasm(decodeBase64Wasm(req.body?.wasm_base64), {
      yangIdentity: getChandraIdentity(),
      expectedYinPubPem: req.body?.expected_yin_pub_pem || '',
    });
    res.json({
      ok: true,
      wasm_base64: Buffer.from(out.wasm).toString('base64'),
      wasm_sha256: out.wasm_sha256,
      submission: out.submission,
    });
  }));

  app.post('/api/yang/cegar/repair', wrap(async (req, res) => {
    res.json(
      await runCegarSpatialRepair({
        scene: req.body?.scene || {},
        fraymusUrl: req.body?.fraymus_url || 'http://127.0.0.1:4040',
        maxLoops: Number(req.body?.max_loops) || 3,
      })
    );
  }));

  // ── Phase 4: Living Lesson `.wasm` Field-Kit Compiler, FMP/1 Mesh & Bell-202 Acoustic Modem ──
  app.post('/api/yang/lessons/compile', wrap((req, res) => {
    const out = compileLivingLessonCapsule({
      title: req.body?.title || 'NOMAD Field Lesson',
      cite: req.body?.cite || 'Project NOMAD',
      markdownText: req.body?.markdown_text || '',
      bpm: Number(req.body?.bpm) || 120,
      identity: getChandraIdentity(),
    });
    const mesh = buildFmp1CartridgeBroadcast({
      wasmSha256: out.wasm_sha256,
      filename: out.meta.filename,
      kind: out.meta.kind,
      fxId: out.fx_id,
      bytes: out.bytes,
      title: out.title,
    });
    res.json({
      ok: true,
      title: out.title,
      cite: out.cite,
      bpm: out.bpm,
      slot_5_start_ms: out.slot_5_start_ms,
      svg_bytes: out.svg_bytes,
      wasm_sha256: out.wasm_sha256,
      wasm_base64: Buffer.from(out.wasm).toString('base64'),
      fmp1_announce: mesh,
    });
  }));

  app.post('/api/yang/lessons/inspect', wrap((req, res) => {
    res.json(
      inspectAndRunLivingLessonCapsule(decodeBase64Wasm(req.body?.wasm_base64), {
        slot: Number(req.body?.slot) || 1,
        bpm: Number(req.body?.bpm) || 120,
        expectedPublicKeyPem: req.body?.expected_public_key_pem || '',
      })
    );
  }));

  app.post('/api/yang/acoustic/encode', wrap((req, res) => {
    const out = encodeAcousticBurst(String(req.body?.text || ''), {
      sampleRate: Number(req.body?.sample_rate) || 48_000,
      baud: Number(req.body?.baud) || 300,
    });
    res.json({
      ok: true,
      payload_bytes: out.payload_bytes,
      duration_sec: out.duration_sec,
      crc16_hex: out.crc16_hex,
      wav_base64: out.wav.toString('base64'),
    });
  }));

  app.post('/api/yang/acoustic/decode', wrap((req, res) => {
    const wavBuf = Buffer.from(String(req.body?.wav_base64 || ''), 'base64');
    res.json(decodeAcousticBurst(wavBuf, { sampleRate: Number(req.body?.sample_rate) || 48_000 }));
  }));
}
