# FRAYMUS OS `v2.4.0` — Zero-to-Hero 4-Agent Gauntlet Report & Studio Upgrade

> **4 Specialist Agents Audited Every Engine, Route, Crypto Boundary, Canvas & Live Tab — Then We Closed Every Verified P0/P1/P2 Bug & Shipped 4 Breakthrough Zero-Dep Studio Engines.**  
> **Verification:** `npm test` (`unified.test.mjs` + `gauntlet-zero-to-hero.test.mjs` + Python `test_block_proxy.py` `4/4`) **100% PASS** · `chandra-fraymus` Cross-Repo Suite **20/20 PASS** · Live 5-Tab Browser Re-QA **5/5 PASS · 0 Console Errors · 0 API Failures** · **59 Validated MCP Tools** · **0 npm Dependencies**.

---

## 1. Wave 1 — Red-Team Security & Systems Gauntlet (Closed P0 / P1 / P2 Findings)

| ID | Severity | Vulnerability / Systems Defect Found | Verified Fix Shipped |
|---|---|---|---|
| **P0-1** | Critical | `routePromptToWasmSkillCore` executed `.skill.wasm` without Ed25519 signature check and allowed Memory (`0x05`) / Start (`0x08`) WASM bombs | Signed `code_sha256` & `route_sha256` in `fraymus.baseline`; enforced strict Tier-W section allowlist `{0x00,0x01,0x03,0x07,0x0a}`, `512 KiB` cap, pinned studio Ed25519 verification & `Number.isFinite()` |
| **P0-2** | Critical | Arbitrary `patternRegex` allowed catastrophic ReDoS on every chat turn | Added ReDoS guard rejecting nested unbounded quantifiers, backreferences, lookarounds, `>160` char regexes & `>512` char prompts |
| **P0-3** | Critical | SSRF & Blackout bypass via caller-supplied `ollama_url` / `base_url` + `OPENAI_API_KEY` exfiltration to custom `openai_base_url` | Enforced strict loopback-or-configured origin guard + `redirect: "error"` across `portalSidekick.js` and `fraynixPartner.js`; `OPENAI_API_KEY` never forwarded off `api.openai.com` |
| **P0-4** | Critical | `constellationBridge.js` URL-fragment SSRF (`http://127.0.0.1:PORT/path#`) & `FRAYMUS_CHANDRA_TOKEN` leak | Strict bare-origin `new URL()` validator rejecting path/query/fragment/credentials + `redirect: "error"` + token pinned strictly to configured default origin |
| **P0-5** | Critical | Walkie-Talkie async race allowed concurrent frame replay & `max_turns` bypass during `await dispatchToolFn()` | Added synchronous in-flight `s.busy` lock + post-await `s.dissolved` check + session TTL pruning (`<= 64` active) + `64 KB` doc cap |
| **P0-6** | Critical | Same-origin stored XSS via unsandboxed inline `.svg` on `/api/workspace/download` | Added `Content-Security-Policy: default-src 'none'; sandbox` on `streamWorkspaceMediaFile` + forced `Content-Disposition: attachment` for `.svg` |
| **P1-2** | High | SVA-ER/1 Merkle root silently truncated to last 25 ledger entries while claiming full `entry_count` | Exposed `all_entry_hashes` in `proofLedger.js` and computed Merkle root across every entry (`28/28` verified) |
| **P1-3** | High | `INT32_MAX` signed `i32` overflow in Lesson beat-timer WASM (`beat_for_second(2147483647, 1) -> -2147483648`) | Fixed WASM opcode branch (`q >= 8 -> return 9`) + gated `WebAssembly.Module` on `wasmValid` |
| **P1-4/5** | High | Acoustic modem `baud` division/OOM crash & unbounded `fs.readFileSync` before size checks | Enforced `baud in [50, 2400]`, `sampleRate in [8000, 96000]`, and `fs.statSync().size` caps before reads across `wasmTransmuter.js`, `lessonCompiler.js`, `nomadPortal.js`, `server.mjs` |
| **P1-6** | High | `world_oracle.py` read non-existent `local_offset` instead of `local_center_z` + lacked vertical-dive basis guard | Fixed `local_center_z` primitive elevation + ported `math.hypot(fx, fy) < 1e-4` camera basis guard |
| **P1-7/8** | High | WASM ULEB128 6-byte wrap, duplicate singleton section differential, malformed Ollama stream `tools` schema & Windows UTF-8 stdio mojibake | Fixed `readUleb128`, rejected duplicate singleton sections, wrapped streaming Ollama `tools` properly, and reconfigured `python_worker.py` `sys.stdin/stdout` to UTF-8 |

---

## 2. Wave 2 — Breakthrough Zero-Dep Creative Media Engines (59 MCP Tools)

1. **Procedural 4-Stem 48 kHz Beat/Synth Sequencer ([`engines/media/beatSynthEngine.js`](engines/media/beatSynthEngine.js)):**
   - Pure Float64 DSP + `wasmAudioDsp.js` generating deterministic stereo mixes + 4 isolated stems (`drums.wav`, `bass.wav`, `chords.wav`, `lead.wav`) across 5 presets (`cyber_noir`, `lo_fi_cinema`, `trailer_pulse`, `ambient_drone`, `boom_bap`) at any BPM/Key/Scale/Seed with exact `onset_times_sec[]`.
2. **Industry-Standard `.cube` 3D LUT Generator & FFmpeg `lut3d` Engine ([`engines/media/cubeLutEngine.js`](engines/media/cubeLutEngine.js)):**
   - Exports spec-compliant `LUT_3D_SIZE 17/33` `.cube` files (`4,913` RGB triplets) loadable in **DaVinci Resolve, Adobe Premiere Pro, Final Cut Pro, and FFmpeg `lut3d`**, automatically emitted on every `Steal The Look` clone (with fixed `filmmaking_vault.py` preset/camera IDs!).
3. **Real Stereo Waveform Peaks & Transient Onset Extractor ([`engines/media/waveformPeaks.js`](engines/media/waveformPeaks.js)):**
   - Extracts `180`–`512` stereo Peak/RMS buckets + energy-flux onset markers rendered directly onto `#mpcScopeCanvas`!
4. **Executable Multi-Asset `.studio.wasm` Master Cartridge Packager ([`engines/media/studioCartridge.js`](engines/media/studioCartridge.js)):**
   - Bundles scene JSON + `.cube` LUT + `.otio` + SVGs into ONE Ed25519-signed, RFC 6962 asset Merkle-tree verified, zero-import executable WebAssembly 1.0 cartridge exporting `asset_count()`, `bpm()`, `total_duration_ms()`, and `slot_for_ms(ms)`!

---

## 3. Live 5-Tab Cockpit Visual Proof (`http://127.0.0.1:4040`, `1440×900`, `0` Console Errors)

### `⌘K` Global Command Palette, Fixed Loupe & Single-Row 5-Tab Studio
![Global Command Palette & Single-Row 5-Tab Studio](docs/images/hero-1-command-palette.png)

### Tab 2 — HiDPI Optical Blocking Table (`▶ Play / ⏸ Pause`, Projected 2.5D Isometric Grid & Non-Overlapping Labels)
![Optical Blocking Table in 2.5D Isometric Mode](docs/images/hero-2-blocking-isometric.png)

### Tab 3 — 4-Stem Beat Synth, Real Stereo Waveform + Beat Onsets, Resolve `.cube` LUT & MPC-9 Pads (`data-slot="1..9"`)
![Beat Synth, Real Stereo Waveform & .cube 3D LUT](docs/images/hero-3-beat-synth-waveform.png)

### Tab 4 — Executable Multi-Asset `.studio.wasm` Master Cartridge (`MERKLE + ED25519 VERIFIED ✓` & Clean Barcode)
![Studio Master .wasm Cartridge & Clean Hardware Spine Barcode](docs/images/hero-4-studio-master-wasm.png)

### Tab 5 — Unified Obsidian Fraynix Partner Studio, Red/Blue Gate & Working `0.071 ms` Zero-LLM Formula Crystallizer
![Fraynix Partner Studio & 0.071ms Zero-LLM Formula Crystallizer](docs/images/hero-5-partner-crystallizer.png)
