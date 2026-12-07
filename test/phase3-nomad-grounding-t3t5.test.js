import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { generateCartridgeIdentity } from '../server/fraymus/encoding/wasm.js';
import { verifyClaimedResponse } from '../server/media/epistemic-grounder.js';
import { EpistemicWorldMemory } from '../server/intelligence/world-memory.js';
import {
  gradeSubmissionWasm,
  packChallengeWasm,
  runCegarSpatialRepair,
  solveChallengeWasm,
} from '../server/intelligence/t3-t5-foundry-client.js';
import { importAndVerifyWasmSkill } from '../server/intelligence/wasm-skill-runner.js';

const FRAYMUS_ROOT = path.resolve(process.cwd(), '..', 'fraymus-os');
const FOUNDRY_PY = path.join(FRAYMUS_ROOT, 'engines', 'mender', 'challenge_foundry.py');
const skillCrystYin = await import(pathToFileURL(path.join(FRAYMUS_ROOT, 'engines/media/skillCrystallizer.js')).href);

function runFoundryPy(cmd, payload) {
  const stdout = execFileSync('python', [FOUNDRY_PY, cmd, JSON.stringify(payload)], {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  return JSON.parse(stdout);
}

test('Phase 3.1: Claim-Compiled Epistemic Grounder Verifies NOMAD Quotes + WASM Math & Blocks Hallucinations', () => {
  const source =
    'Ready.gov Water Disinfection Guide: Use 8 drops of unscented household bleach (5.25% to 6% sodium hypochlorite) per gallon of clear water. Let stand 30 minutes before drinking.';

  const goodReply = [
    'OBS[Ready.gov Water Disinfection]: "Use 8 drops of unscented household bleach (5.25% to 6% sodium hypochlorite) per gallon of clear water."',
    'CALC: 8 * 5 = 40',
    'ANSWER: For 5 gallons of clear water, use 40 drops of unscented bleach and wait 30 minutes.',
  ].join('\n');

  const okCheck = verifyClaimedResponse({ sourceText: source, cite: 'Ready.gov', replyText: goodReply });
  assert.equal(okCheck.ok, true);
  assert.equal(okCheck.evidence_tier, 'T1');
  assert.equal(okCheck.status, 'GROUNDED');
  assert.equal(okCheck.calc_checks[0].actual, 40);

  const hallucinatedReply = [
    'OBS[Ready.gov]: "Boil water with 2 cups of bleach per gallon."',
    'CALC: 8 * 5 = 99',
    'ANSWER: Add 99 drops.',
  ].join('\n');

  const badCheck = verifyClaimedResponse({ sourceText: source, cite: 'Ready.gov', replyText: hallucinatedReply });
  assert.equal(badCheck.ok, false);
  assert.equal(badCheck.evidence_tier, 'T0');
  assert.equal(badCheck.status, 'HALLUCINATION_BLOCKED');
  assert.ok(badCheck.failures.length >= 2);
});

test('Phase 3.2: CRDT Epistemic World Memory Semilattice Merge, Tier Dominance & Conflict-Preserving DISPUTED State', () => {
  const yinId = generateCartridgeIdentity('yin-mem');
  const yangId = generateCartridgeIdentity('yang-mem');
  const memYin = new EpistemicWorldMemory({ identity: yinId });
  const memYang = new EpistemicWorldMemory({ identity: yangId });

  memYin.upsert({ key: 'dipole_const', claim: 'Half-wave dipole meter constant', value: 142.65, evidence_tier: 'T4', cite: 'ARRL' });
  memYin.upsert({ key: 'scene_fps', claim: 'Master timeline fps', value: 24, evidence_tier: 'T2' });

  // Yang has a lower-tier rumor on dipole_const (should NOT overwrite Yin's T4) and an equal-tier conflict on scene_fps!
  memYang.upsert({ key: 'dipole_const', claim: 'Guess', value: 150, evidence_tier: 'T1' });
  memYang.upsert({ key: 'scene_fps', claim: 'Alternate fps', value: 30, evidence_tier: 'T2' });
  memYang.upsert({ key: 'nomad_books', claim: 'Offline books mounted', value: 41, evidence_tier: 'T4' });

  const deltaWasm = memYang.exportDeltaWasm({ minTier: 'T1' });
  const merged = memYin.importDeltaWasm(deltaWasm.wasm, { expectedPublicKeyPem: yangId.public_key_pem });

  assert.equal(merged.ok, true);
  assert.equal(merged.summary.ignored_lower_tier, 1);
  assert.equal(merged.summary.disputed, 1);
  assert.equal(merged.summary.inserted, 1);
  assert.deepEqual(merged.disputed_keys, ['scene_fps']);

  const snap = Object.fromEntries(memYin.snapshot().map((a) => [a.key, a]));
  assert.equal(snap.dipole_const.value, 142.65); // T4 preserved!
  assert.equal(snap.scene_fps.disputed, true);
  assert.equal(snap.scene_fps.conflict_values.length, 2);
  assert.equal(snap.nomad_books.value, 41);
});

test('Phase 3.3: Full Cross-Repo True T3/T5 Benchmark Foundry (Python challenge_foundry -> challenge.wasm -> Yang Solve -> grade.wasm)', async () => {
  const yinId = generateCartridgeIdentity('yin-foundry');
  const yangId = generateCartridgeIdentity('chandra-yang-solver');
  const seed = 20261207;

  // 1. Yin Python Foundry generates held-out challenge WITHOUT expected answers
  const pack = runFoundryPy('generate', { seed });
  assert.equal(pack.protocol, 'FRYM-BENCH/1');
  assert.equal(pack.count, 4);
  assert.equal(pack.items[0].expected, undefined);

  // 2. Yin seals challenge_<seed>.wasm
  const challengeCart = packChallengeWasm(pack, { identity: yinId });

  // 3. Yang verifies Yin's challenge cartridge, solves all 4 items programmatically (WASM + crypto), seals submission_<seed>.wasm
  const solved = solveChallengeWasm(challengeCart.wasm, {
    yangIdentity: yangId,
    expectedYinPubPem: yinId.public_key_pem,
  });
  assert.equal(solved.ok, true);
  assert.equal(Object.keys(solved.submission.answers).length, 4);

  // 4. Yin verifies Yang's submission signature & cross-signer separation, grades via Python oracle -> achieves TRUE Tier T5!
  const graded = await gradeSubmissionWasm({
    challengeWasmBuf: challengeCart.wasm,
    submissionWasmBuf: solved.wasm,
    yinIdentity: yinId,
    expectedYangPubPem: yangId.public_key_pem,
    gradeFn: (s, answers, crossSigner) => runFoundryPy('grade', { seed: s, answers, cross_signer: crossSigner }),
  });
  assert.equal(graded.ok, true);
  assert.equal(graded.verdict.passed, 4);
  assert.equal(graded.verdict.total, 4);
  assert.equal(graded.verdict.score, 1);
  assert.equal(graded.verdict.cross_signer, true);
  assert.equal(graded.verdict.evidence_tier, 'T5');
});

test('Phase 3.4: CEGAR Spatial Repair Strategy & Yin <1ms Zero-LLM FRYM-SKILL/1 Cartridge Routing (+ Yang T5 Import)', async () => {
  // 1. CEGAR spatial repair resolves a collision counterexample in 2 loops
  const repaired = await runCegarSpatialRepair({
    scene: { entities: [{ id: 'hero', pos: [0, 0, 0] }, { id: 'crate', pos: [0.2, 0, 0] }] },
    maxLoops: 3,
    oracleFn: async (sc) => {
      const dist = Math.abs(sc.entities[1].pos[0] - sc.entities[0].pos[0]);
      if (dist < 1.2) return { ok: false, issues: [{ code: 'collision', entity_id: 'crate', message: 'AABB overlap detected' }] };
      return { ok: true, issues: [], visible_pct: 0.92 };
    },
  });
  assert.equal(repaired.ok, true);
  assert.equal(repaired.loops, 2);
  assert.ok(repaired.repaired_scene.entities[1].pos[0] >= 1.2);

  // 2. Yin crystallizes a zero-LLM FRYM-SKILL/1 cartridge and routes prompt at <1ms, 0 tokens
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'yin-cryst-'));
  try {
    const cryst = skillCrystYin.crystallizeSkillToWasmCore({
      workspaceDir: tmpWs,
      name: 'percent_off_price',
      patternRegex: '\\$?(\\d+(?:\\.\\d+)?)\\s+is\\s+(\\d+(?:\\.\\d+)?)%\\s+off',
      formula: 'price * (1 - pct / 100)',
      params: ['price', 'pct'],
      examples: [
        { args: [100, 20], expect: 80 },
        { args: [250, 10], expect: 225 },
      ],
    });
    assert.equal(cryst.ok, true);

    const routed = skillCrystYin.routePromptToWasmSkillCore({
      workspaceDir: tmpWs,
      prompt: 'How much when $240 is 25% off?',
    });
    assert.equal(routed.matched, true);
    assert.equal(routed.result, 180);
    assert.equal(routed.llm_tokens_used, 0);

    // 3. Yang independently imports Yin's crystallized skill cartridge and promotes it to Tier T5!
    const wasmBytes = fs.readFileSync(path.join(tmpWs, cryst.rel_path));
    const yangImported = importAndVerifyWasmSkill(wasmBytes, { localFxId: 'FX-CHANDRA-YANG-9999' });
    assert.equal(yangImported.ok, true);
    assert.equal(yangImported.achieved_tier, 'T5');
    assert.equal(yangImported.cross_signer_verified, true);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});
