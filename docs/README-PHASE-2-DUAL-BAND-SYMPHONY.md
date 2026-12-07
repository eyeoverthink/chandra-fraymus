# Phase 2 — Dual-Band Symphony, Studio Film Crew & Constellation Bridge

![FRAYMUS OS × CHANDRA — Phase 2 Dual-Band Symphony & Constellation Bridge](images/phase2-dual-band-symphony.jpg)

> **Status:** Complete & Cross-Repo Verified (`node --test test/phase2-dual-band-constellation.test.js` — **4/4 PASS in 341 ms**)  
> **Core Principle:** Yin (`FRAYMUS OS`) and Yang (`Chandra`) stay 100% decoupled. When running solo (or under `FRAYMUS_BLACKOUT=1`), Yin degrades in `< 600 ms` with zero errors; when paired on loopback or via Stdio MCP, Chandra mounts all 42 FRAYMUS OS tools as `studio.*`, unlocks the **Studio Film Crew** Band, and verifies Yin's `SVA-ER/1` Merkle receipts offline.

---

## What Was Built

### 1. Yang `FraymusStudioBridge` & Dynamic `studio.*` Tool Mounting
- **Module:** [`server/fleet/fraymus-os-mcp.js`](../server/fleet/fraymus-os-mcp.js) + exported `StdioMcpConnection` in [`server/mcp/client.js`](../server/mcp/client.js)
- Spawns or connects to `fraymus-os/gateway/mcp-hub.mjs` over zero-dependency newline-delimited JSON-RPC 2.0 Stdio MCP and mounts all **42 FRAYMUS OS tools** cleanly under `studio.<tool_name>` (`group: 'studio'`).
- Calling `detach()` shuts down the child cleanly and deregisters all mounted tools without crashing Chandra.

### 2. `studio-film-crew` Band Preset (`Yin ↔ Yang`)
- **Module:** [`server/bands/store.js`](../server/bands/store.js) (`INSTRUMENTS` + `TEMPLATES`) & `STUDIO_FILM_CREW_PRESET`
- Adds 3 dedicated studio instruments (`director`, `editor`, `auditor`) alongside `researcher`:
  1. **Researcher (`nomad.*` / `kolibri.*`)** — grounds scene lore in offline NOMAD books.
  2. **3D Director (`studio.scene_patch_existing`, `studio.filmmaking_seedance_compile`, `studio.world_oracle_verify`)** — blocks 3D geometry, runs CEGAR physics/visibility verification, and compiles Seedance 2.5 prompts.
  3. **Cut Editor (`studio.ascii_eval_video`, `studio.ascii_stitch_board`, `studio.filmmaking_multicam_plan`)** — performs 9-square MPC cuts, B/C-Cam `>=4s` splits, Rec.709 grading, and `.otio` export.
  4. **Proof Auditor (`studio.proof_verify_ledger`, `studio.nomad_export_sva_receipt`)** — seals Ed25519 `SVA-ER/1` Merkle receipts.

### 3. Zero-Dependency Offline Bilateral `SVA-ER/1` Verifier
- **Module:** [`server/fleet/yin-receipt-verifier.js`](../server/fleet/yin-receipt-verifier.js)
- Verifies FRAYMUS OS (`nomadPortal.js#exportSvaEr1ReceiptCore`) receipts completely offline without external npm packages: enforces Curve25519 small-order torsion guards (`isWeakPublicKey()`), recomputes domain-separated `leaf:` / `node:` SHA-256 Merkle roots, and verifies the raw 32-byte Ed25519 signature + deliverable hash.

### 4. Yin Strictly Optional Constellation Bridge & SSE Live Streaming
- **Yin Bridge:** `fraymus-os/engines/media/constellationBridge.js` + `GET /api/constellation/probe` & `POST /api/constellation/invoke`
  - Unlocks 3 optional actions when paired (`score_with_chandra`, `grow_into_episode`, `make_cutout_playable`) + the 8th orbital Guest Slot (`guest_chandra`).
  - Refuses non-loopback targets unless configured by `FRAYMUS_CHANDRA_URL` and respects `FRAYMUS_BLACKOUT=1` immediately.
- **SSE Live Streaming (`fraymus-os/gateway/server.mjs` + `portalSidekick.js`):**
  - `POST /api/sidekick/chat/stream` — streams Ollama NDJSON tokens live (`event: token`, `event: tool_call`, `event: tool_result`, `event: done`).
  - `GET /api/band/jam/stream` — live SSE Band Jam ticker streaming synchronized reactions across all 7 Bandmates for any Portal URL or prompt.

---

## Verification Evidence

```text
✔ Phase 2.1: Studio Film Crew Band Preset & Tool Bindings (1.1 ms)
✔ Phase 2.2: Bilateral Offline SVA-ER/1 Merkle Receipt Verification (Yin Mint -> Yang Verify & Tamper Reject) (20.1 ms)
✔ Phase 2.3: Yang FraymusStudioBridge Live Stdio MCP Mount (42 Tools) & Graceful Detach (140.8 ms)
✔ Phase 2.4: Yin Constellation Bridge Solo Fallback, Blackout Guard & Live Loopback Pairing (35.5 ms)
pass 4 / fail 0 (340.8 ms)
```

*Next: [Phase 3 — Claim-Compiled NOMAD Grounding, CRDT World Memory & True T3/T5 Benchmark Foundry](README-PHASE-3-NOMAD-GROUNDING-AND-T3T5-AGI.md).*
