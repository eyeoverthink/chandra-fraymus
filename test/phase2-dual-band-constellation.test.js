import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createFraymusOsBridge, STUDIO_FILM_CREW_PRESET } from '../server/fleet/fraymus-os-mcp.js';
import { verifyYinSvaEr1Receipt } from '../server/fleet/yin-receipt-verifier.js';

const FRAYMUS_ROOT = path.resolve(process.cwd(), '..', 'fraymus-os');
const nomadYin = await import(pathToFileURL(path.join(FRAYMUS_ROOT, 'engines/media/nomadPortal.js')).href);
const proofYin = await import(pathToFileURL(path.join(FRAYMUS_ROOT, 'engines/media/proofLedger.js')).href);
const constellationYin = await import(pathToFileURL(path.join(FRAYMUS_ROOT, 'engines/media/constellationBridge.js')).href);

test('Phase 2.1: Studio Film Crew Band Preset & Tool Bindings', () => {
  assert.equal(STUDIO_FILM_CREW_PRESET.id, 'studio-film-crew');
  assert.deepEqual(STUDIO_FILM_CREW_PRESET.instruments, ['researcher', 'director', 'editor', 'auditor']);
  assert.ok(STUDIO_FILM_CREW_PRESET.tool_bindings.director.includes('studio.filmmaking_seedance_compile'));
  assert.ok(STUDIO_FILM_CREW_PRESET.tool_bindings.auditor.includes('studio.proof_verify_ledger'));
});

test('Phase 2.2: Bilateral Offline SVA-ER/1 Merkle Receipt Verification (Yin Mint -> Yang Verify & Tamper Reject)', () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'yang-yin-svaer1-'));
  try {
    proofYin.appendProofReceiptCore({
      workspaceDir: tmpWs,
      engine: 'media',
      kind: 'scene.blocked',
      evidenceTier: 'T2',
      summary: 'Alley rain 35mm dolly-in scene verified',
    });
    proofYin.appendProofReceiptCore({
      workspaceDir: tmpWs,
      engine: 'mender',
      kind: 'oracle.verified',
      evidenceTier: 'T2',
      summary: 'Zero swept AABB collisions and 82% hero visibility',
    });

    const exported = nomadYin.exportSvaEr1ReceiptCore({ workspaceDir: tmpWs, missionId: 'phase2_test' });
    assert.equal(exported.ok, true);
    assert.equal(exported.spec, 'sva-er/1');

    // Yang independently verifies Yin's receipt offline with zero external packages
    const verified = verifyYinSvaEr1Receipt(exported, {
      expectedPublicKeyHex: exported.statement.public_key_hex,
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.outcome, 'verified');
    assert.equal(verified.merkle_ok, true);
    assert.equal(verified.signature_ok, true);
    assert.equal(verified.weak_key_rejected, false);
    assert.ok(verified.entry_count >= 2);

    // Tampering with statement breaks Ed25519 signature immediately
    const tampered = structuredClone(exported);
    tampered.statement.entry_count = 999;
    const bad = verifyYinSvaEr1Receipt(tampered, { expectedPublicKeyHex: exported.statement.public_key_hex });
    assert.equal(bad.ok, false);
    assert.equal(bad.outcome, 'rejected');
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('Phase 2.3: Yang FraymusStudioBridge Live Stdio MCP Mount (42 Tools) & Graceful Detach', async () => {
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'yang-yin-stdio-'));
  const bridge = createFraymusOsBridge({ fraymusUrl: 'http://127.0.0.1:49999', timeoutMs: 300 });
  try {
    // Offline HTTP probe degrades cleanly with zero thrown exceptions
    const offline = await bridge.probe();
    assert.equal(offline.online, false);

    // Live Stdio MCP mount of FRAYMUS OS's 42 tools as `studio.*`
    const connected = await bridge.connectStdio({ fraymusRoot: FRAYMUS_ROOT, workspaceDir: tmpWs });
    assert.equal(connected.ok, true);
    assert.ok(connected.mounted >= 40, `Expected >=40 mounted Yin tools, got ${connected.mounted}`);
    const bandTool = connected.tools.find((t) => t.name === 'studio.band_meet_members');
    assert.ok(bandTool, 'Expected studio.band_meet_members to be mounted');

    const res = await bandTool.execute({});
    assert.equal(res.ok, true);
    assert.ok(res.output);

    const detached = await bridge.detach();
    assert.equal(detached.ok, true);
    assert.equal(bridge.online, false);
  } finally {
    await bridge.detach();
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('Phase 2.4: Yin Constellation Bridge Solo Fallback, Blackout Guard & Live Loopback Pairing', async () => {
  // 1. Blackout mode never touches network
  const blackout = await constellationYin.probeChandraConstellationCore({ blackoutMode: true });
  assert.equal(blackout.paired, false);
  assert.equal(blackout.mode, 'solo_blackout');

  // 2. Offline port degrades quietly in solo_yin mode
  const solo = await constellationYin.probeChandraConstellationCore({
    chandraUrl: 'http://127.0.0.1:49998',
    timeoutMs: 250,
  });
  assert.equal(solo.ok, true);
  assert.equal(solo.paired, false);
  assert.equal(solo.mode, 'solo_yin');

  // 3. Mock loopback Yang responds -> Yin lights up Magnetic Pairing & 8th Guest Slot
  const mockYang = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/health') return res.end(JSON.stringify({ ok: true, service: 'chandra-yang' }));
    if (req.url === '/api/yang/identity') return res.end(JSON.stringify({ ok: true, fx_id: 'FX-CHANDRA-YANG-0001' }));
    if (req.url === '/api/mail' && req.method === 'POST') return res.end(JSON.stringify({ id: 77, ok: true }));
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => mockYang.listen(0, '127.0.0.1', resolve));
  const { port } = mockYang.address();
  try {
    const paired = await constellationYin.probeChandraConstellationCore({ chandraUrl: `http://127.0.0.1:${port}` });
    assert.equal(paired.paired, true);
    assert.equal(paired.mode, 'yin_yang_paired');
    assert.equal(paired.guest_slot_active, true);
    assert.equal(paired.yang_fx_id, 'FX-CHANDRA-YANG-0001');
    assert.equal(paired.actions.length, 3);

    const invoked = await constellationYin.invokeChandraConstellationActionCore({
      action: 'score_with_chandra',
      payload: { scene: 'neon_rooftop', bpm: 118 },
      chandraUrl: `http://127.0.0.1:${port}`,
    });
    assert.equal(invoked.ok, true);
    assert.equal(invoked.paired, true);
    assert.equal(invoked.chandra_response.id, 77);
  } finally {
    mockYang.close();
  }
});
