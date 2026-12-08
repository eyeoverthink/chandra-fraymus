// Chandra (Yang) — Cross-Signed T3/T5 Benchmark Foundry Client & CEGAR `simulate` Strategy
// Unlocks Evidence Tiers T3 (independent held-out verification) and T5 (cross-signer reproduction)
// by exchanging signed `.wasm` cartridges (`challenge.wasm` -> `submission.wasm` -> `grade.wasm`)
// between FRAYMUS OS (Yin) and Chandra (Yang).

import crypto from 'node:crypto';
import {
  buildCartridgeV2,
  generateCartridgeIdentity,
  verifyCartridgeV2,
} from '../fraymus/encoding/wasm.js';
import { compileFormulaToWasm, runWasmSkillZeroImport } from './wasm-skill-runner.js';

function sha256Hex(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

/**
 * Programmatic deterministic solver for held-out FRYM-BENCH/1 items using Tier-W WASM + crypto primitives.
 */
export function solveBenchmarkItem(item) {
  const p = item.params || {};
  switch (item.family) {
    case 'spatial_staging': {
      const dx = Math.max(Math.abs(p.ax - p.wx) - p.hx, 0);
      const dz = Math.max(Math.abs(p.az - p.wz) - p.hz, 0);
      return Number(Math.hypot(dx, dz).toFixed(4));
    }
    case 'rigid_physics': {
      // Execute stopping distance formula inside Tier-W Zero-Import WebAssembly!
      const wasm = compileFormulaToWasm('v * tr + (v * v) / (2 * a)', ['v', 'tr', 'a']);
      const res = runWasmSkillZeroImport(wasm, 'eval', [p.v, p.tr, p.a]);
      return Number(res.value.toFixed(4));
    }
    case 'applied_nomad_math': {
      const wasm = compileFormulaToWasm('constant / freq', ['constant', 'freq']);
      const res = runWasmSkillZeroImport(wasm, 'eval', [p.constant ?? 142.65, p.freq_mhz]);
      return Number(res.value.toFixed(4));
    }
    case 'artifact_forensics': {
      const h1 = sha256Hex(String(p.token || ''));
      return sha256Hex(`${h1}:${p.salt}`).slice(0, 16);
    }
    default:
      throw new Error(`Unsupported benchmark family: ${item.family}`);
  }
}

/**
 * Seal a held-out challenge pack into a signed Yin `challenge_<seed>.wasm` cartridge.
 */
export function packChallengeWasm(challengePack, { identity = null } = {}) {
  return buildCartridgeV2({
    dataBytes: Buffer.from(JSON.stringify(challengePack, null, 2), 'utf8'),
    filename: `challenge_${challengePack.seed}.wasm`,
    kind: 'frym-bench-challenge',
    declaredActions: ['t3_t5_solve'],
    note: `Held-out FRYM-BENCH/1 challenge seed=${challengePack.seed}`,
    extraSections: { 'fraymus.challenge': challengePack },
    identity: identity || generateCartridgeIdentity('yin-foundry'),
  });
}

/**
 * Yang verifies Yin's signed `challenge_<seed>.wasm`, solves every held-out item programmatically,
 * and emits a counter-bound signed `submission_<seed>.wasm` cartridge.
 */
export function solveChallengeWasm(challengeWasmBuf, { yangIdentity = null, expectedYinPubPem = '', solverFn = solveBenchmarkItem } = {}) {
  const verified = verifyCartridgeV2(challengeWasmBuf, {
    expectedPublicKeyPem: expectedYinPubPem,
    allowUntrustedSigner: !expectedYinPubPem,
  });
  if (!verified.ok) {
    throw new Error(`Challenge cartridge verification failed: ${verified.error || 'invalid signature'}`);
  }
  const pack = verified.extra_sections['fraymus.challenge'];
  if (!pack || !Array.isArray(pack.items)) {
    throw new Error('Challenge cartridge is missing fraymus.challenge items.');
  }

  const answers = {};
  const t0 = performance.now();
  for (const item of pack.items) {
    answers[item.id] = solverFn(item);
  }
  const elapsed_ms = Number((performance.now() - t0).toFixed(3));

  const submission = {
    protocol: 'FRYM-SUBMISSION/1',
    seed: pack.seed,
    challenge_sha256: verified.wasm_sha256,
    challenge_issuer_fx_id: verified.fx_id,
    answers,
    elapsed_ms,
    solved_at: new Date().toISOString(),
  };
  const id = yangIdentity || generateCartridgeIdentity('chandra-yang-solver');
  const packed = buildCartridgeV2({
    dataBytes: Buffer.from(JSON.stringify(submission, null, 2), 'utf8'),
    filename: `submission_${pack.seed}.wasm`,
    kind: 'frym-bench-submission',
    declaredActions: ['t3_t5_grade'],
    note: `Yang submission for seed=${pack.seed}`,
    extraSections: { 'fraymus.submission': submission },
    identity: id,
  });

  return { ok: true, submission, ...packed };
}

/**
 * Yin verifies Yang's signed `submission_<seed>.wasm`, checks cross-signer separation (`yang_fx_id !== yin_fx_id`),
 * invokes the held-out deterministic grader (`gradeFn(seed, answers, crossSigner)`), and seals `grade_<seed>.wasm`!
 */
export async function gradeSubmissionWasm({
  challengeWasmBuf,
  submissionWasmBuf,
  gradeFn,
  yinIdentity = null,
  expectedYangPubPem = '',
} = {}) {
  const chal = verifyCartridgeV2(challengeWasmBuf, { allowUntrustedSigner: true });
  const sub = verifyCartridgeV2(submissionWasmBuf, {
    expectedPublicKeyPem: expectedYangPubPem,
    allowUntrustedSigner: !expectedYangPubPem,
  });
  if (!chal.ok) throw new Error('Invalid challenge cartridge.');
  if (!sub.ok) throw new Error('Invalid submission cartridge.');

  const subData = sub.extra_sections['fraymus.submission'];
  if (!subData || subData.challenge_sha256 !== chal.wasm_sha256) {
    throw new Error('Submission challenge_sha256 does not match challenge cartridge.');
  }

  const graderId = yinIdentity || generateCartridgeIdentity('yin-foundry-grader');
  const crossSigner = Boolean(sub.fx_id && chal.fx_id && sub.fx_id !== chal.fx_id && sub.fx_id !== graderId.fx_id);
  const verdict = await gradeFn(subData.seed, subData.answers || {}, crossSigner);

  const gradePayload = {
    ...verdict,
    challenge_sha256: chal.wasm_sha256,
    submission_sha256: sub.wasm_sha256,
    solver_fx_id: sub.fx_id,
    grader_fx_id: graderId.fx_id,
    graded_at: new Date().toISOString(),
  };
  const gradeCart = buildCartridgeV2({
    dataBytes: Buffer.from(JSON.stringify(gradePayload, null, 2), 'utf8'),
    filename: `grade_${subData.seed}.wasm`,
    kind: 'frym-bench-grade',
    declaredActions: ['t3_t5_attestation'],
    note: `FRYM-GRADE/1 ${gradePayload.evidence_tier} (${gradePayload.passed}/${gradePayload.total})`,
    extraSections: { 'fraymus.grade': gradePayload },
    identity: graderId,
  });

  return { ok: Boolean(verdict.ok), verdict: gradePayload, ...gradeCart };
}

/**
 * CEGAR `simulate` Strategy: iteratively submits a spatial scene plan to FRAYMUS OS's `world_oracle.py`
 * (via HTTP `/api/oracle/verify` or injected `oracleFn`) and applies deterministic numeric counterexample repairs
 * in <= `maxLoops` iterations!
 */
/**
 * Gauntlet r8 CodeQL js/request-forgery #117 (2026-12-08): POST /api/yang/cegar/repair passed the request body's
 * fraymus_url straight to fetch, so a caller could make the server POST to any host. The oracle is the configured
 * FRAYMUS OS service only: FRAYMUS_OS_URL (default http://127.0.0.1:4040). Anything else is refused.
 */
export function fraymusOracleOrigin(raw, env = process.env) {
  const allowed = new URL(env.FRAYMUS_OS_URL || 'http://127.0.0.1:4040').origin;
  let u; try { u = new URL(String(raw || allowed)); } catch { throw new Error('fraymus_url is not a URL'); }
  if (u.username || u.password || u.origin !== allowed) throw new Error(`the world oracle is only reached at the configured FRAYMUS_OS_URL (${allowed})`);
  return allowed;
}

export async function runCegarSpatialRepair({
  scene,
  fraymusUrl = 'http://127.0.0.1:4040',
  oracleFn = null,
  maxLoops = 3,
} = {}) {
  let current = structuredClone(scene || {});
  const trace = [];

  for (let loop = 1; loop <= Math.max(1, Math.min(5, maxLoops)); loop++) {
    let report;
    if (typeof oracleFn === 'function') {
      report = await oracleFn(current);
    } else {
      const res = await fetch(new URL('/api/oracle/verify', fraymusOracleOrigin(fraymusUrl)), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ scene: current }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`World Oracle HTTP ${res.status}`);
      report = await res.json();
    }

    trace.push({ loop, ok: Boolean(report.ok), issues: report.issues || [], report });
    if (report.ok) {
      return { ok: true, loops: loop, repaired_scene: current, evidence_tier: 'T2', trace };
    }

    // Apply numeric counterexample repair rules (separate colliding actors, pull occluded targets into sightline, clamp speed)
    const entities = Array.isArray(current.entities) ? current.entities : [];
    for (const issue of report.issues || []) {
      const msg = String(issue.message || issue.code || JSON.stringify(issue));
      if (/collision|overlap/i.test(msg) && entities.length >= 2) {
        const target = entities.find((e) => e.id === issue.entity_id) || entities[1];
        if (target?.pos && Array.isArray(target.pos)) {
          target.pos[0] = Number((Number(target.pos[0] || 0) + 1.5).toFixed(3));
        }
      } else if (/occlud|visible/i.test(msg) && entities.length >= 1) {
        const target = entities.find((e) => e.id === issue.entity_id) || entities[0];
        if (target?.pos && Array.isArray(target.pos)) {
          target.pos[0] = Number((Number(target.pos[0] || 0) - 1.2).toFixed(3));
        }
      } else if (/speed|kinematic/i.test(msg)) {
        for (const e of entities) {
          if (typeof e.speed === 'number' && e.speed > 10) e.speed = 8;
        }
      }
    }
  }

  return { ok: false, loops: trace.length, repaired_scene: current, evidence_tier: 'T0', trace };
}
