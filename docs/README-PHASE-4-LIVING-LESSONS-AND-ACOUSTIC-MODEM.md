# Phase 4 — Living Lesson Field-Kit Capsules, Mirror Airlock & FRAY-TAPE Acoustic Modem

![FRAYMUS OS × CHANDRA — Phase 4 Living Lessons, Mirror Airlock & Acoustic Modem](images/phase4-living-lessons-acoustic-modem.jpg)

> **Status:** Complete & Cross-Repo Verified (`node --test test/phase4-living-lessons-acoustic-modem.test.js` — **4/4 PASS in 122 ms**)  
> **Core Principle:** Even with **zero internet, zero Wi-Fi, zero cloud, and zero LLM**, Yin (`FRAYMUS OS`) and Yang (`Chandra`) compile offline Project NOMAD survival/technical knowledge into executable signed `.wasm` Dead-Drop Capsules, scrub every secret crossing the Portal boundary through the Mirror Airlock, and exchange Ed25519 receipts or Walkie-Talkie invites over **playable Bell-202 audio waves**.

---

## What Was Built

### 1. Air-Gapped "Living Lesson" `.wasm` Dead-Drop Capsules & FMP/1 LAN Broadcast
- **Yang Compiler:** [`server/media/living-lesson-exporter.js`](../server/media/living-lesson-exporter.js)
- **Yin Standalone Compiler:** `fraymus-os/engines/media/lessonCompiler.js` (`POST /api/lesson/compile`)
- Deterministically converts any Project NOMAD / Kolibri / local Markdown guide into ONE Ed25519-signed `.wasm` capsule containing:
  - **Executable Zero-Import WASM 1.0 Beat-Timer (`eval(slot, bpm) -> start_ms`)** — runs in `< 1 ms` in any browser or offline node.
  - **`fraymus.source`** — verbatim text + SHA-256 citation anchor.
  - **`fraymus.scene`** — 9-square storyboard beats (Slots `1–9`) with Camera Vault moves.
  - **`fraymus.svg`** — printable 9-panel visual field manual SVG card.
  - **`buildFmp1CartridgeBroadcast()`** — compact `FMP/1` LAN Raspberry Pi mesh announcement frame.

### 2. Bidirectional Bell-202 FSK Acoustic Modem (`Yin WAV ↔ Yang WAV`)
- **Yang Modem:** [`server/media/acoustic-modem.js`](../server/media/acoustic-modem.js) (`POST /api/yang/acoustic/{encode,decode}`)
- **Yin Modem:** `fraymus-os/engines/media/wasmAudioDsp.js` (`encodeSonicPacketToPcm` / `decodeSonicPacketFromPcm`)
- **Wire Protocol:** 48 kHz mono 16-bit RIFF WAVE, 300-baud Bell-202 FSK (`1200 Hz = bit 1`, `2200 Hz = bit 0`), `[0x55, 0x55, 0x7E]` sync preamble, length header, Goertzel DFT demodulator, and CRC-16 CCITT integrity verification.
- Verified **both directions** across repos: Yin encodes Walkie-Talkie invites to WAV → Yang decodes; Yang encodes NOMAD survival recipes to WAV → Yin decodes.

### 3. Looking-Glass Dual-Side Mirror Airlock (`REA` Secret Scrubbing)
- **Yin Module:** `fraymus-os/engines/media/mirrorAirlock.js` (`POST /api/airlock/scrub`)
- Automatically scrubs PEM private keys, API keys (`sk-*`), GitHub tokens (`ghp_*`), AWS keys (`AKIA*`), JWTs, Bearer tokens, SSNs, emails, and high-entropy (`>= 4.5` bits/char) blobs before any text crosses between Portal and Studio, returning a SHA-256 clean-content receipt.

---

## Verification Evidence

```text
✔ Phase 4.1: Yang Living Lesson .wasm Dead-Drop Capsule + Embedded WASM Beat Timer + FMP/1 LAN Broadcast (8.8 ms)
✔ Phase 4.2: Yin Offline Living Lesson Compiler -> Cross-Verified by Yang Air-Gapped Inspector (9.4 ms)
✔ Phase 4.3: Cross-Repo Bell-202 FSK Acoustic Modem Round-Trip (Yin WAV -> Yang Decode & Yang WAV -> Yin Decode) (19.8 ms)
✔ Phase 4.4: Looking-Glass Mirror Airlock Mandatory Secret & PII Scrubbing (0.8 ms)
pass 4 / fail 0 (121.6 ms)
```

*Next: [Phase 5 — Flagship Sovereign Studio UI & Live Browser Verification](README-PHASE-5-ULTIMATE-STUDIO-UX.md).*
