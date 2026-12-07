# Phase 1 — Dissolving Walkie-Talkie (`PTT-MCP`) & Sovereign `.wasm` Cartridges v2

![FRAYMUS OS (Yin) <-> CHANDRA (Yang) — Phase 1 Architecture](images/phase1-walkie-cartridge-architecture.jpg)

> **Status:** Complete & Cross-Repo Verified (`node --test test/phase1-yang-walkie-cartridge.test.js` — **3/3 PASS in 235 ms**)  
> **Core Principle:** `FRAYMUS OS` (**Yin**) stays 100% zero-dependency and standalone; `Chandra` (**Yang**) speaks the exact same Ed25519, X25519, and WebAssembly 1.0 custom-section protocol so pairing unlocks ephemeral encrypted collaboration and cross-signer **Evidence Tier T5** without persistent tokens or static lock-in.

---

## What Was Built

### 1. True Two-Party Dissolving Walkie-Talkie (`PTT-MCP`)
- **Yang Client:** [`server/mcp/walkie-client.js`](../server/mcp/walkie-client.js)
- **Yin Host Upgrade:** `fraymus-os/engines/media/walkieTunnel.js` (`externalYangSignPub` / `externalYangDhPub` + `receiveExternalWalkieFrameCore`) & `POST /api/walkie/frame`
- **How It Works:**
  1. Yang generates ephemeral Ed25519 + X25519 keys (`generateYangEphemeralKeys()`). Yin **never** sees Yang's private keys.
  2. Yin mints a lock bound to `pair_id = YY-SHA256(yin_pub || yang_pub || nonce)` and exports a spec-valid `.wasm` cartridge containing a **real zero-import executable WebAssembly turn-guard** (`allow_turn(seq, max_turns)`), tool allowlist (`1–5` tools), TTL, and Ed25519 studio signature.
  3. Yang verifies `WebAssembly.validate()`, Curve25519 small-order torsion guards (`isWeakPublicKey()`), Ed25519 signature, and instantiates the embedded `allow_turn` WASM guard.
  4. Both sides derive an ephemeral AES-256-GCM session key via `HKDF-SHA256(X25519, salt=pair_id, info="fraymus-ptt-mcp-v1")`. Every Push-to-Talk turn is Ed25519-signed, encrypted with `AAD = pair_id:seq:prev_ratchet`, and forward-ratcheted via `SHA-256(canonical_reply)`.
  5. **Auto-Dissolve:** The moment a matching deliverable SHA-256 passes through both sides — or the turn budget hits 0, TTL expires, or either operator hits **DISSOLVE** — both sides zero-fill their RAM AES keys (`Buffer.fill(0)`), clear private PEMs, permanently tombstone `pair_id`, and seal an Ed25519 dissolution proof.

### 2. Sovereign `.wasm` Cartridge v2 & Multi-Studio Relay Chain
- **Module:** [`server/fraymus/encoding/wasm.js`](../server/fraymus/encoding/wasm.js)
- Eliminates 33% base64 bloat by storing **raw binary `fraymus.data`** alongside canonical `fraymus.meta`, optional executable zero-import WASM 1.0 bytecode, custom sections (`fraymus.route`, `fraymus.evidence`, `fraymus.ecs`, `fraymus.source`), Ed25519 `fraymus.baseline`, and append-only **`fraymus.relay`** multi-studio counter-signatures.
- **100% Bidirectional Wire Compatibility:** Verified end-to-end across both codebases (**Yin mints → Yang verifies & counter-signs Hop #1 → Yin counter-signs Hop #2 → Yang verifies full 2-hop chain & rejects 1-byte tamper**).

### 3. Tier-W Zero-Import WebAssembly Skill Compiler & Cross-Signer **Tier T5**
- **Module:** [`server/intelligence/wasm-skill-runner.js`](../server/intelligence/wasm-skill-runner.js)
- Includes a genuine recursive-descent arithmetic parser + IEEE-754 little-endian `f64` WebAssembly 1.0 bytecode compiler (`compileFormulaToWasm`).
- **Tier-W Sandbox (`runWasmSkillZeroImport`):** Inspects the WASM binary and **rejects any module containing an Import Section (`0x02`)** before instantiating `WebAssembly.Instance(mod, {})` — guaranteeing zero `fs`, zero `net`, and zero `env` access in `< 1 ms`.
- **Hollow Control + Tier T5 Promotion:** Rejects constant or input-echo stand-in skills (`T1`), seals deterministic multi-example skills (`T4`) into portable `FRYM-SKILL/1` `.wasm` cartridges, and promotes cartridges independently re-executed by a second Ed25519 signer to **Evidence Tier T5**.

### 4. Yang REST API Surface
- **Router:** [`server/routes-yang-yin.js`](../server/routes-yang-yin.js) mounted in [`server/app.js`](../server/app.js):
  - `GET /api/yang/identity`
  - `POST /api/yang/walkie/{ephemeral-keys,inspect,dial,turn,dissolve}`, `GET /api/yang/walkie/sessions`
  - `POST /api/yang/wasm/{build,verify,cosign}`
  - `POST /api/yang/skills/{compile-wasm,import-wasm,run-wasm}`

---

## Verification Evidence

```text
✔ Phase 1.1: Live Cross-Repo Yin <-> Yang Two-Party Encrypted Dissolving Walkie-Talkie (PTT-MCP) (49.7 ms)
✔ Phase 1.2: Sovereign Cartridge v2 Cross-Repo Round-Trip & Multi-Studio Relay Chain (Yin -> Yang -> Yin) (39.7 ms)
✔ Phase 1.3: Tier-W Zero-Import FRYM-SKILL/1 Compiler, <1ms Execution & Cross-Signer Tier T5 Promotion (6.6 ms)
pass 3 / fail 0 (235.8 ms)
```

*Next: [Phase 2 — Dual-Band Symphony, Studio Film Crew & Constellation Bridge](README-PHASE-2-DUAL-BAND-SYMPHONY.md).*
