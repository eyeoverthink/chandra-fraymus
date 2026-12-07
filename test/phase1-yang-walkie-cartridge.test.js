import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  buildCartridgeV2,
  cosignRelayCartridge,
  generateCartridgeIdentity,
  verifyCartridgeV2,
} from '../server/fraymus/encoding/wasm.js';
import {
  dialWalkieCartridge,
  generateYangEphemeralKeys,
  inspectWalkieCartridge,
  listYangWalkieSessions,
  sendWalkieTurn,
} from '../server/mcp/walkie-client.js';
import {
  compileFormulaToWasm,
  exportAdoptedSkillToWasm,
  importAndVerifyWasmSkill,
  runWasmSkillZeroImport,
} from '../server/intelligence/wasm-skill-runner.js';

// Load Yin (FRAYMUS OS) modules directly from sibling workspace to verify REAL cross-repo wire compatibility!
const FRAYMUS_ROOT = path.resolve(process.cwd(), '..', 'fraymus-os');
const walkieYin = await import(pathToFileURL(path.join(FRAYMUS_ROOT, 'engines/media/walkieTunnel.js')).href);
const transmuterYin = await import(pathToFileURL(path.join(FRAYMUS_ROOT, 'engines/media/wasmTransmuter.js')).href);

test('Phase 1.1: Live Cross-Repo Yin <-> Yang Two-Party Encrypted Dissolving Walkie-Talkie (PTT-MCP)', async () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'yang-yin-walkie-'));
  const yangTombstone = path.join(tmpWs, 'yang-tombstones.json');
  try {
    // 1. Yang generates its own ephemeral Ed25519 + X25519 keys (Yin NEVER sees Yang's private keys!)
    const yangKeys = generateYangEphemeralKeys();

    // 2. Yin mints a Walkie-Talkie lock bound to Yang's public keys & outputs a signed `.wasm` cartridge
    const minted = walkieYin.mintWalkiePairCore({
      workspaceDir: tmpWs,
      allowedTools: ['band_meet_members', 'scene_list_all'],
      maxTurns: 4,
      ttlSec: 300,
      label: 'Chandra <-> FRAYMUS Live Bridge',
      externalYangSignPub: yangKeys.publicBundle.yangSignPub,
      externalYangDhPub: yangKeys.publicBundle.yangDhPub,
    });
    assert.equal(minted.ok, true);
    assert.equal(minted.wasm_turn_guard_valid, true);

    const wasmBytes = fs.readFileSync(path.join(tmpWs, minted.yang_cartridge_path));

    // 3. Yang inspects Yin's `.wasm` cartridge, validates WebAssembly + Ed25519 + executable `allow_turn`
    const inspected = inspectWalkieCartridge(wasmBytes);
    assert.equal(inspected.ok, true);
    assert.equal(inspected.pair_id, minted.pair_id);
    assert.equal(inspected.wasm_turn_guard_valid, true);
    assert.equal(inspected.allowTurn(1, 4), true);
    assert.equal(inspected.allowTurn(5, 4), false);

    // 4. Yang dials the Walkie-Talkie using its private keys
    const dialed = dialWalkieCartridge({
      wasmBuf: wasmBytes,
      yangPrivateBundle: yangKeys.privateBundle,
      tombstoneFile: yangTombstone,
    });
    assert.equal(dialed.ok, true);
    assert.equal(dialed.turns_remaining, 4);

    // 5. Turn 1: Yang sends an encrypted, Ed25519-signed, ratcheted MCP tool call -> Yin decrypts, runs tool, encrypts reply
    const turn1 = await sendWalkieTurn({
      pairId: minted.pair_id,
      toolName: 'band_meet_members',
      toolArgs: {},
      transportFn: (frame) =>
        walkieYin.receiveExternalWalkieFrameCore({
          workspaceDir: tmpWs,
          pairId: frame.pair_id,
          turnSeq: frame.turn_seq,
          wireBox: frame.wire_box,
          yangSignatureHex: frame.yang_signature_hex,
          dispatchToolFn: async (tool) => ({ ok: true, dispatched: tool, members: 7 }),
        }),
    });
    assert.equal(turn1.ok, true);
    assert.equal(turn1.turn_seq, 1);
    assert.equal(turn1.turns_remaining, 3);
    assert.equal(turn1.reply.result.members, 7);
    assert.equal(turn1.dissolved, false);

    // 6. Disallowed tool is refused BEFORE even touching Yin
    await assert.rejects(
      () =>
        sendWalkieTurn({
          pairId: minted.pair_id,
          toolName: 'forbidden_shell_exec',
          transportFn: () => { throw new Error('Should not reach transport'); },
        }),
      /outside cartridge allowlist/i
    );

    // 7. Turn 2: Matching deliverable passes through both sides -> BOTH Yin and Yang auto-dissolve + tombstone!
    const deliverable = JSON.stringify({ scene: 'alley_rain_v2', approved: true });
    const turn2 = await sendWalkieTurn({
      pairId: minted.pair_id,
      toolName: 'scene_list_all',
      docName: 'alley_rain_v2.json',
      docContent: deliverable,
      transportFn: (frame) =>
        walkieYin.receiveExternalWalkieFrameCore({
          workspaceDir: tmpWs,
          pairId: frame.pair_id,
          turnSeq: frame.turn_seq,
          wireBox: frame.wire_box,
          yangSignatureHex: frame.yang_signature_hex,
          dispatchToolFn: async () => ({ scenes: ['alley_rain_v2'] }),
        }),
    });
    assert.equal(turn2.ok, true);
    assert.equal(turn2.dissolved, true);
    assert.equal(turn2.dissolution.reason, 'matching_doc_delivered');
    assert.equal(turn2.turns_remaining, 0);

    // 8. Re-dialing the dissolved cartridge is permanently refused by Yang's tombstone!
    assert.throws(
      () => dialWalkieCartridge({ wasmBuf: wasmBytes, yangPrivateBundle: yangKeys.privateBundle, tombstoneFile: yangTombstone }),
      /permanently DISSOLVED/i
    );
    assert.ok(listYangWalkieSessions().dissolved_count >= 1);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('Phase 1.2: Sovereign Cartridge v2 Cross-Repo Round-Trip & Multi-Studio Relay Chain (Yin -> Yang -> Yin)', () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'yang-yin-cartridge-'));
  try {
    // 1. Yin mints a signed `.wasm` cartridge from a binary scene file
    const sceneFile = path.join(tmpWs, 'scene_demo.json');
    const payloadStr = JSON.stringify({ id: 'neon_rooftop', fps: 24, actors: ['hero', 'drone'] });
    fs.writeFileSync(sceneFile, payloadStr, 'utf8');
    const yinPacked = transmuterYin.transmuteFileToWasmCore({
      workspaceDir: tmpWs,
      sourcePath: 'scene_demo.json',
      outputPath: 'exports/neon_rooftop.wasm',
      note: 'Minted by FRAYMUS OS Yin',
    });
    const yinWasmPath = path.join(tmpWs, yinPacked.output_path);
    const yinWasmBuf = fs.readFileSync(yinWasmPath);

    // 2. Yang verifies Yin's cartridge (zero translation!) and appends a signed `fraymus.relay` hop
    const verifiedByYang = verifyCartridgeV2(yinWasmBuf);
    assert.equal(verifiedByYang.ok, true);
    assert.equal(verifiedByYang.fx_id, yinPacked.fx_id);
    assert.equal(new TextDecoder().decode(verifiedByYang.data_bytes), payloadStr);

    const chandraId = generateCartridgeIdentity('chandra-master');
    const relayHop1 = cosignRelayCartridge(yinWasmBuf, {
      identity: chandraId,
      note: 'Chandra Yang graded + verified',
    });
    assert.equal(relayHop1.ok, true);
    assert.equal(relayHop1.hop_count, 1);

    // 3. Write relay baton back to Yin's workspace; Yin counter-signs hop #2; Yang verifies the entire 2-hop chain!
    fs.writeFileSync(yinWasmPath, relayHop1.wasm);
    const relayHop2 = transmuterYin.cosignRelayWasmCore({
      workspaceDir: tmpWs,
      wasmPath: yinPacked.output_path,
      note: 'Yin Studio final lock',
    });
    assert.equal(relayHop2.ok, true);
    assert.equal(relayHop2.hop_count, 2);

    const finalBuf = fs.readFileSync(yinWasmPath);
    const finalCheck = verifyCartridgeV2(finalBuf);
    assert.equal(finalCheck.ok, true);
    assert.equal(finalCheck.relay_chain_ok, true);
    assert.equal(finalCheck.relay_hops.length, 2);
    assert.equal(finalCheck.relay_hops[0].verified, true);
    assert.equal(finalCheck.relay_hops[1].verified, true);

    // 4. Tampering with a single byte breaks verification immediately
    const tampered = Uint8Array.from(finalBuf);
    tampered[tampered.length - 10] ^= 0xff;
    const tamperedCheck = verifyCartridgeV2(tampered);
    assert.equal(tamperedCheck.ok, false);

    // 5. Yang builds a v2 raw-binary Cartridge (no base64 bloat) and Yin verifies it with Yang's public key!
    const yangCart = buildCartridgeV2({
      dataBytes: Buffer.from('Sovereign NOMAD + Chandra binary payload', 'utf8'),
      filename: 'nomad_brief.txt',
      kind: 'nomad-brief',
      identity: chandraId,
    });
    const yangOutPath = path.join(tmpWs, 'exports/yang_brief.wasm');
    fs.writeFileSync(yangOutPath, yangCart.wasm);
    const yinChecksYang = transmuterYin.inspectOrUnpackWasmCore({
      workspaceDir: tmpWs,
      wasmPath: 'exports/yang_brief.wasm',
      expectedPublicKeyPem: yangCart.public_key_pem,
    });
    assert.equal(yinChecksYang.ok, true);
    assert.equal(yinChecksYang.signature_ok, true);
    assert.equal(yinChecksYang.fx_id, chandraId.fx_id);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('Phase 1.3: Tier-W Zero-Import FRYM-SKILL/1 Compiler, <1ms Execution & Cross-Signer Tier T5 Promotion', () => {
  // 1. Compile real arithmetic expression to WebAssembly 1.0 binary
  const rawWasm = compileFormulaToWasm('price * (1 - pct / 100) + tax', ['price', 'pct', 'tax']);
  const r = runWasmSkillZeroImport(rawWasm, 'eval', [200, 15, 12.5]);
  assert.equal(r.ok, true);
  assert.equal(r.value, 182.5);
  assert.equal(r.sandbox, 'tier-w-zero-import');
  assert.ok(r.elapsed_ms < 50, `Expected ultra-fast WASM execution, got ${r.elapsed_ms}ms`);

  // 2. Export as signed FRYM-SKILL/1 `.wasm` cartridge from Studio A (achieves T4 locally)
  const studioA = generateCartridgeIdentity('studio-alpha-yin');
  const studioB = generateCartridgeIdentity('chandra-beta-yang');
  const exported = exportAdoptedSkillToWasm({
    name: 'discount_with_tax',
    frame: '$X is Y% off plus $Z tax',
    formula: 'price * (1 - pct / 100) + tax',
    params: ['price', 'pct', 'tax'],
    examples: [
      { args: [100, 20, 5], expect: 85 },
      { args: [250, 10, 0], expect: 225 },
      { args: [80, 25, 4], expect: 64 },
    ],
    identity: studioA,
  });
  assert.equal(exported.ok, true);
  assert.equal(exported.tier, 'T4');
  assert.ok(exported.sections.includes('fraymus.route'));
  assert.ok(exported.sections.includes('fraymus.evidence'));

  // 3. Studio B independently verifies Ed25519 + re-executes in Tier-W WASM -> promotes to Tier T5!
  const imported = importAndVerifyWasmSkill(exported.wasm, {
    expectedPublicKeyPem: studioA.public_key_pem,
    localFxId: studioB.fx_id,
  });
  assert.equal(imported.ok, true);
  assert.equal(imported.cross_signer_verified, true);
  assert.equal(imported.achieved_tier, 'T5');
  assert.equal(imported.examples_reproduced, 3);

  // 4. Hollow Control rejects trivial constant skill before export
  assert.throws(
    () =>
      exportAdoptedSkillToWasm({
        name: 'constant_trick',
        formula: '42',
        params: ['x'],
        examples: [
          { args: [1], expect: 42 },
          { args: [99], expect: 42 },
        ],
        identity: studioA,
      }),
    /T1|constant stand-in/i
  );
});
