# Phase 3 — Claim-Compiled NOMAD Grounding, CRDT World Memory & True T3/T5 Benchmark Foundry

![FRAYMUS OS × CHANDRA × NOMAD — Phase 3 Epistemic Grounding & T3/T5 Foundry](images/phase3-nomad-grounding-t3t5.jpg)

> **Status:** Complete & Cross-Repo Verified (`node --test test/phase3-nomad-grounding-t3t5.test.js` — **4/4 PASS in 412 ms**)  
> **Breakthrough:** Because Yin (`FRAYMUS OS`) and Yang (`Chandra`) stay independent with separate Ed25519 keys, Yin's seeded Python Benchmark Foundry can issue held-out `challenge.wasm` packs (without answers), Yang solves them programmatically into signed `submission.wasm` cartridges, and Yin grades them deterministically into signed `grade.wasm` attestations — mathematically unlocking **Evidence Tiers T3 & T5**!

---

## What Was Built

### 1. Claim-Compiled Epistemic Grounder & `nomad-bridge.js` Upgrade
- **Module:** [`server/media/epistemic-grounder.js`](../server/media/epistemic-grounder.js) + opt-in `X-Fraymus-Claim-Compile: 1` hook in [`server/media/nomad-bridge.js`](../server/media/nomad-bridge.js)
- Parses `OBS[cite]`, `CALC:`, `ANSWER:`, and `UNKNOWN:` blocks from 4B–8B local Ollama replies.
- Mechanically verifies every `OBS` quote as an exact substring of the offline Project NOMAD reference page AND compiles/evaluates every `CALC:` expression inside our **Tier-W Zero-Import WebAssembly compiler** (`wasm-skill-runner.js`) — blocking fabricated medical dosages and math hallucinations before they reach the user.

### 2. Conflict-Preserving CRDT Epistemic World Memory (`.wasm` Delta Sync)
- **Module:** [`server/intelligence/world-memory.js`](../server/intelligence/world-memory.js)
- Evidence-tiered join-semilattice (`T5 > T4 > T3 > T2 > T1 > T0`) with Thompson Beta utility posteriors (`alpha / (alpha + beta)`).
- Higher tiers strictly dominate lower tiers; equal-tier disagreements from distinct signers are **never silently overwritten** — both claims are preserved under **`disputed: true`**.
- Exports & imports deltas as Ed25519-signed Sovereign `.wasm` Cartridges v2 (`fraymus.memory`).

### 3. Deterministic Held-Out Benchmark Foundry (`challenge_foundry.py`) & Cross-Signed T3/T5 Protocol
- **Yin Foundry:** `fraymus-os/engines/mender/challenge_foundry.py` across 4 real deterministic families:
  1. `spatial_staging` — 3D Euclidean AABB clearance
  2. `rigid_physics` — kinematic stopping distance `v*t_r + v^2/(2a)`
  3. `applied_nomad_math` — half-wave dipole antenna sizing (`142.65 / f_MHz`)
  4. `artifact_forensics` — two-stage SHA-256 chain verification
- **Yang Solver & CEGAR `simulate` Strategy:** [`server/intelligence/t3-t5-foundry-client.js`](../server/intelligence/t3-t5-foundry-client.js)
  - Verifies Yin's `challenge_<seed>.wasm`, solves items via Tier-W WASM + SHA-256 into `submission_<seed>.wasm`, and receives Yin's `grade_<seed>.wasm` attaining **Tier T5** (`cross_signer: true`, `4/4`).
  - `runCegarSpatialRepair()` iteratively submits scenes to FRAYMUS OS's `world_oracle.py` and repairs collisions/occlusions in `<= 3` loops.

### 4. Yin Zero-LLM Skill Crystallizer (`< 1 ms`, `0 Tokens`)
- **Module:** `fraymus-os/engines/media/skillCrystallizer.js`
- Compiles repeated verified numeric formulas into signed `FRYM-SKILL/1` `.wasm` cartridges stored in `/workspace/skills/`, intercepts matching prompts at `< 1 ms` with **0 LLM tokens**, and exports cartridges that Chandra independently verifies and promotes to **Tier T5**.

---

## Verification Evidence

```text
✔ Phase 3.1: Claim-Compiled Epistemic Grounder Verifies NOMAD Quotes + WASM Math & Blocks Hallucinations (3.8 ms)
✔ Phase 3.2: CRDT Epistemic World Memory Semilattice Merge, Tier Dominance & Conflict-Preserving DISPUTED State (10.9 ms)
✔ Phase 3.3: Full Cross-Repo True T3/T5 Benchmark Foundry (Python challenge_foundry -> challenge.wasm -> Yang Solve -> grade.wasm) (261.4 ms)
✔ Phase 3.4: CEGAR Spatial Repair Strategy & Yin <1ms Zero-LLM FRYM-SKILL/1 Cartridge Routing (+ Yang T5 Import) (14.5 ms)
pass 4 / fail 0 (411.8 ms)
```

*Next: [Phase 4 — Living Lesson Field-Kit Compiler, FMP/1 LAN Mesh, Mirror Airlock & FRAY-TAPE Acoustic Modem](README-PHASE-4-LIVING-LESSONS-AND-ACOUSTIC-MODEM.md).*
