# Skins + Viral Engine — Plan 1 of 4: Engine Core (dry run) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Chandra runs a `.skin` timeline and the Viral Engine skin end to end — Watch → Score → Make → Judge — producing judged drafts with signed keyframes and a 72-hour dry-run report; it never posts.

**Architecture:** A small skin runtime (`server/skins/`) validates `.skin` v1 files and executes beats against a capability registry; the Viral Engine's capabilities live in `server/viral/` (sources, scoring, pack making, judges) and register themselves. Keyframes are chained receipts through `server/fleet/receipts.js`. Drafts land in the existing `distribution_runs` outbox with `mode:'auto'`, `status:'draft'`.

**Tech Stack:** Node 26 ESM, better-sqlite3 (`server/db.js`), `node:test` via `scripts/run-tests.mjs`, `@eyeoverthink/sva-gate`, existing `server/safe-fetch.js`, `server/intelligence/model-pool.js`, `server/media/commercial.js`.

**Spec:** `docs/superpowers/specs/2026-12-07-skins-viral-engine-design.md`

**The other plans (written after this one ships):** 2 Publishing (Bluesky, YouTube private, Instagram via VPS URL, caps/cooldown/kill switch, receipts per post); 3 Cockpit + lite mode (Chrome side panel); 4 Style learning (variants, analytics read-back, bandit, style scout).

## Global Constraints

- Official APIs and open feeds only; never scrape or automate gemini.google.com, X, TikTok or Instagram web pages.
- Every outbound fetch goes through `publicFetch` (`server/safe-fetch.js`); fetched text is untrusted and tools carry `network:'external'`.
- Skins are data, never code; unknown capability ⇒ refuse to run with a named error.
- Rule gates run before model gates; a model gate never overrides a failed rule gate.
- `onFail.fork_take`: rerun from the named beat with failing gate reasons injected, at most `maxTakes`, then the item becomes a failed draft with reasons.
- Radar interval 5 min (`every: "5m"`); YouTube only for the top 10 candidates every 30 min.
- Packs made only for topics scoring ≥ `threshold − 15`, at most 3 per hour, queued; the flat renderer is CPU-only and never takes `D:\Models\fraymus\gpu.lock`.
- Corroboration minimum 2 independent sources; novelty minimum 0.6; on-voice minimum 0.8.
- Blocked categories (tragedy/disaster, health/medical, elections/politics, breaking crime, minors) ⇒ draft only, ever.
- Style kit defaults: hook card on frame 1, karaoke word-by-word captions, a new beat every 3–5 s, loop ending, 15 s default (30 s optional), safe-zone bands on 1080×1920: top 240, bottom 420, right 170, left 65 px (configurable).
- Media checks unchanged: exact length, −14 LUFS ±1, true peak ≤ −1 dBTP, end-card overlap.
- This plan never posts and adds no posting route.
- `/api/viral/*` write routes are admin scope (add to `ADMIN_API_ROUTES` in `server/mcp/auth.js`).

## Review Focus

1. A source is down or rate-limited (429) mid-scan — the scan continues with the others, marks the source down, backs off; it never throws out of the loop.
2. The same story arrives from several sources with different titles — it clusters into one topic (and counts as corroboration), not several.
3. The model pool doesn't answer — the on-voice gate returns "not run" ⇒ the pack stays a draft marked unjudged, never "passed".
4. A blocked-category topic scores 99 — it is still never queued for posting; it may be drafted, flagged blocked.
5. Two scans overlap (slow scan + timer) — single-flight; the second is skipped, not run in parallel.

---

### Task 1: `.skin` v1 schema, validator and the Viral Engine skin file

**Files:**
- Create: `docs/skins/skin-v1.schema.json`, `server/skins/schema.js`, `skins/viral-engine.skin.json`
- Test: `test/skin-schema.test.js`

**Interfaces:**
- Produces: `validateSkin(obj: object, { capabilities?: Set<string> }) -> { ok: boolean, errors: string[] }` — structural checks per spec §5 (version `"1"`, id, inputs, tracks with runtime ∈ chandra|browser|colab, beats referencing existing tracks, gates with kind rule|model, `onFail.action` ∈ fork_take|draft, `when` only on publish beats) plus, when `capabilities` is given, every `step.use` and rule-gate `use` must be in it (`unknown capability: X`).
- Produces: `loadSkin(path) -> object` (JSON.parse + validate, throws with the errors joined).

- [ ] **Step 1: Write the failing tests** — `skin-schema.test.js`: the shipped `skins/viral-engine.skin.json` validates; a skin with a beat on a missing track fails with `beat "x" uses unknown track "y"`; a gate with `kind:"script"` fails; a `"code"` key anywhere fails (`skins are data, not code`); with `capabilities=new Set(['radar.scan'])` the viral skin fails naming each missing capability.
- [ ] **Step 2: Run** `node scripts/run-tests.mjs test/skin-schema.test.js` — expect FAIL (module missing).
- [ ] **Step 3: Implement** `validateSkin`/`loadSkin` in `server/skins/schema.js` (hand-written checks; the JSON Schema file documents the format for outsiders and is loaded only by the test to confirm it parses). Write `skins/viral-engine.skin.json` exactly as spec §5's example, with the Global Constraints values.
- [ ] **Step 4: Run** the test — expect PASS.
- [ ] **Step 5: Commit** `feat(skins): .skin v1 schema, validator, Viral Engine skin`.

### Task 2: Skin runtime — beats, gates, fork-take, keyframes

**Files:**
- Create: `server/skins/capabilities.js`, `server/skins/runtime.js`, `server/skins/keyframes.js`
- Test: `test/skin-runtime.test.js`

**Interfaces:**
- Consumes: `validateSkin` (Task 1); `appendChainedReceipt(row, mint)` and `mintSvaEr1` (via the same signing path `receipts.js` uses — read `receiptForRun` for the row/mint shape).
- Produces: `registerCapability(name: string, fn: (ctx) => Promise<any>)`, `capabilityNames() -> Set<string>`. Gates with `kind:'model'` carry `rubric` and no `use`; the runtime calls the capability named **`model.rubric`** with `ctx.rubric` (filled from `inputs`), so `validateSkin` requires `model.rubric` to be registered when a skin has model gates.
- Produces: `runSkin(skin, inputs, { onKeyframe?, now? }) -> Promise<{ status: 'done'|'draft'|'failed', items: Item[], takes: number, keyframes: string[] }>` where each beat's `step.use` is called with `ctx = { inputs, prev, item, take, reasons }`; gates return `{ pass: boolean, score?: number, reasons: string[], notRun?: boolean }`.
- Produces: `mintKeyframe({ skinId, beatId, itemKey, verdicts, take }) -> string` (receipt id, kind `skin.keyframe`).

- [ ] **Step 1: Write the failing tests** with fake capabilities: (a) beats run in order and `prev` carries the last output; (b) a failing rule gate skips the model gate and triggers fork_take from the named beat with `reasons` injected, stopping after `maxTakes` (2) with status `draft` and reasons kept; (c) a `notRun` model gate never counts as pass; (d) every passed judge mints one keyframe and the chain still verifies (`verifyChain().ok`); (e) unknown capability refuses before any beat runs.
- [ ] **Step 2: Run** `node scripts/run-tests.mjs test/skin-runtime.test.js` — expect FAIL.
- [ ] **Step 3: Implement** the runtime (sequential per item; gates: all `kind:'rule'` first, then `kind:'model'`; a beat with `when`/`else` evaluates `when` with a tiny whitelist evaluator over `score`, `inputs.*`, `all_gates_passed`, `category_blocked` — no `eval`).
- [ ] **Step 4: Run** the test — expect PASS.
- [ ] **Step 5: Commit** `feat(skins): runtime with rule-before-model gates, fork takes, chained keyframes`.

### Task 3: Radar sources and signal store

**Files:**
- Create: `server/viral/store.js`, `server/viral/sources/hn.js`, `bluesky.js`, `reddit.js`, `rss.js`, `google-trends.js`, `youtube.js`
- Test: `test/viral-sources.test.js`

**Interfaces:**
- Produces: each source exports `fetchSignals({ triggers: Trigger[], since: number, fetch = publicFetch, keys = {} }) -> Promise<Signal[]>` with `Signal = { source, topicText, title, url, metrics: { count?, score?, views?, published }, seenAt }`, plus `SOURCE_NAME` and `RATE = { minIntervalMs }`.
- Produces (`store.js`): `ensureViralTables()` creating `radar_signals(id, source, topic_key, title, url, metrics TEXT, seen_at)` and `radar_sources(source PRIMARY KEY, status, last_ok, last_error, backoff_until)`; `saveSignals(signals)`, `markSource(source, { ok, error })`, `signalsSince(ms)`.
- Endpoints: HN Algolia `https://hn.algolia.com/api/v1/search_by_date?query=…`; Bluesky `https://public.api.bsky.app/xrpc/app.bsky.feed.searchPosts?q=…`; Reddit OAuth app-only (`keys.reddit`), `/r/<sub>/rising`; RSS via the existing feed parser if present (grep `rss` in `server/`), else a minimal XML item extractor; Google Trends daily-trends JSON endpoint with graceful `[]` on failure; YouTube Data API `search.list` (`order=date`, `publishedAfter`) only when called for top candidates (`keys.youtube`).

- [ ] **Step 1: Write the failing tests** with an injected `fetch` returning recorded fixtures (save small JSON/XML fixtures under `test/fixtures/viral/`): each source maps its fixture to Signals; a 429 response makes `fetchSignals` reject with `{ rateLimited: true }`; `markSource` records it and `backoff_until` grows (1m, 2m, 4m… cap 60m).
- [ ] **Step 2: Run** `node scripts/run-tests.mjs test/viral-sources.test.js` — expect FAIL.
- [ ] **Step 3: Implement** the sources and store; each source's tool label is `network:'external'`.
- [ ] **Step 4: Run** the test — expect PASS; also `node scripts/run-tests.mjs test/tool-egress-classification.test.js` stays green.
- [ ] **Step 5: Commit** `feat(viral): radar sources via publicFetch + signal store with backoff`.

### Task 4: Clustering and the 0–100 score

**Files:**
- Create: `server/viral/score.js`
- Test: `test/viral-score.test.js`

**Interfaces:**
- Produces: `topicKey(text) -> string` (lowercase, strip punctuation/stopwords, top 3 content n-grams sorted); `clusterSignals(signals) -> Topic[]` with `Topic = { key, label, signals, sources: Set<string>, firstSeen }`; `scoreTopic(topic, history: Signal[], cfg = DEFAULT_WEIGHTS, { niche, triggers }) -> { score: number, parts: { velocity, acceleration, spread, lead, fit, saturation } }`.
- `DEFAULT_WEIGHTS = { velocity: 0.25, acceleration: 0.2, spread: 0.2, lead: 0.15, fit: 0.2, saturation: -0.2 }` (each part normalised 0–1; final clamped 0–100).

- [ ] **Step 1: Write the failing tests**: three signals titled differently about one story ("OpenAI ships X", "X released by OpenAI", "openai x launch") cluster into one topic with 3 sources; a topic whose last-30-min count doubles vs its baseline scores higher velocity and acceleration than a flat one; a topic already present on 5 YouTube uploads scores a saturation penalty; spread counts distinct sources, not signals; same inputs ⇒ same score (deterministic).
- [ ] **Step 2: Run** `node scripts/run-tests.mjs test/viral-score.test.js` — expect FAIL.
- [ ] **Step 3: Implement** `score.js` per the interfaces (no model calls).
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** `feat(viral): topic clustering and explainable 0-100 score`.

### Task 5: Judges

**Files:**
- Create: `server/viral/judges.js`, `server/media/safe-zone.js`
- Test: `test/viral-judges.test.js`

**Interfaces:**
- Consumes: `extractFactualTerms`, `novelWording` from `@eyeoverthink/sva-gate`; `checkInbound` patterns from `server/fleet/policy/clinical.js` (health signals); `runOnPool` from `server/intelligence/model-pool.js`.
- Produces gate capabilities (all return `{ pass, score?, reasons, notRun? }`): `judgeCorroborated(topic, { min = 2 })`; `judgeBlockedCategories(topic, pack)` (categories listed in Global Constraints; regex lists per category + clinical health patterns; returns `{ pass:false, category }` on a hit); `judgeNovelty(pack, { recentPosts, topExisting, sourceTexts, min = 0.6 })` (fails on factual terms absent from `sourceTexts`); `judgeOnVoice(pack, { voice, min = 0.8, timeoutMs = 20000 })` (`notRun:true` if the pool doesn't answer); `checkSafeZone(textBoxes, { width:1080, height:1920, bands })` in `safe-zone.js` returning `{ ok, violations }`.

- [ ] **Step 1: Write the failing tests**: one-source topic fails corroboration, two pass; "earthquake kills dozens" and "new cancer drug dose" and "election results" each fail blocked-categories with the right category; a caption inventing "300% growth" not in any source fails novelty with that term named; a fake pool that times out ⇒ `notRun:true`; a text box at y=1600 on 1080×1920 violates the bottom band (420 px), one at y=900 doesn't.
- [ ] **Step 2: Run** `node scripts/run-tests.mjs test/viral-judges.test.js` — expect FAIL.
- [ ] **Step 3: Implement** the judges and `checkSafeZone`.
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** `feat(viral): corroboration, blocked-category, novelty, on-voice judges and safe-zone check`.

### Task 6: Make the trend pack (hook, caption, 9:16 video)

**Files:**
- Create: `server/viral/make-pack.js`
- Modify: `server/media/commercial.js` (accept a `style` option for the kit: hook card frame 1, karaoke captions, beat every 3–5 s, loop ending; default off so existing commercials are unchanged), and add the safe-zone check to its package checks when `style` is set.
- Test: `test/viral-make-pack.test.js`

**Interfaces:**
- Consumes: `makeCommercial({ ..., seconds, shapes, outDir, brand })` from `commercial.js`; `PLATFORMS` from `server/distribution/shared.js` for caption limits; `runOnPool`; `judgeOnVoice` (Task 5); `checkSafeZone` (Task 5).
- Produces: `makeTrendPack(topic, { voice, platforms, seconds = 15, outDir, pool }) -> Promise<{ hook, hooks: string[], captions: Record<platform,string>, video: { path, seconds, loudness, checks }, sources: string[] }>` (3 hook candidates, best by on-voice; captions within each platform's limits; video 9:16 via `makeCommercial` with `style:'shortform'`, shapes `['9:16']`).
- Produces: `PackQueue` with `enqueue(topic)`, rule: only `score >= threshold - 15`, max 3 started per rolling hour, single-flight.

- [ ] **Step 1: Write the failing tests** with a fake pool and a fake `makeCommercial`: 3 hooks are requested and the highest on-voice one is chosen; captions respect `PLATFORMS[p].text` limits; `style:'shortform'` is passed; the queue starts at most 3 per hour and rejects `score < threshold-15`; with the real `makeCommercial` (CPU, synthetic SAPI-free silent lines allowed) a 15 s 9:16 render passes media checks and the safe-zone check (mark this one as the slow test).
- [ ] **Step 2: Run** `node scripts/run-tests.mjs test/viral-make-pack.test.js` — expect FAIL.
- [ ] **Step 3: Implement** `make-pack.js` and the `style` option in `commercial.js`.
- [ ] **Step 4: Run** it plus the media suites (`commercial`, `media-r4-fixes`, `endcard`, `flat`) — expect PASS; existing commercials unchanged.
- [ ] **Step 5: Commit** `feat(viral): trend pack — hooks, captions, short-form 9:16 video with safe-zone guard`.

### Task 7: Radar loop, capabilities, drafts in the outbox, routes

**Files:**
- Create: `server/viral/radar.js`, `server/viral/routes.js`, `server/viral/index.js`
- Modify: `server/distribution/scheduler.js` (additive migration: `distribution_runs` gains `mode TEXT`, `trend TEXT`, `score REAL`, `receipt_id TEXT`), `server/app.js` (install routes, start radar behind `CHANDRA_VIRAL=1`), `server/mcp/auth.js` (`/api/viral/` writes ⇒ admin)
- Test: `test/viral-engine.test.js`

**Interfaces:**
- Consumes: Tasks 1–6.
- Produces: `registerViralCapabilities()` registering `radar.scan`, `radar.score`, `make.trendPack`, `judge.corroborated`, `judge.blockedCategories`, `judge.novelty`, `media.checks`, and `model.rubric` (backed by `judgeOnVoice`); `publish.post` registered as a **stub that always returns `{ drafted: true }`** (Plan 2 replaces it).
- Produces: `startRadar({ intervalMs = 300_000, youtubeEveryMs = 1_800_000, skinPath = 'skins/viral-engine.skin.json' }) -> { stop() }` (single-flight; per-source backoff from Task 3).
- Produces routes: `GET /api/viral/radar` (topics + parts), `GET /api/viral/drafts` (from `distribution_runs` where `mode='auto'`), `GET /api/viral/settings`, `POST /api/viral/settings` (admin: niche, triggers, threshold, voice).

- [ ] **Step 1: Write the failing tests** (fake sources/pool/make): one full cycle with two corroborating sources produces a `distribution_runs` row `mode='auto', status='draft'` with trend, score and a keyframe `receipt_id`; a blocked-category topic produces a draft flagged blocked and no queue entry for posting; overlapping `scan()` calls run once; `POST /api/viral/settings` with a run token gets 403, admin 200; a source throwing 429 doesn't stop the cycle.
- [ ] **Step 2: Run** `node scripts/run-tests.mjs test/viral-engine.test.js` — expect FAIL.
- [ ] **Step 3: Implement** radar, routes, capability registration, migration and wiring.
- [ ] **Step 4: Run** it plus `api-scope`, `redteam-r3-scope`, `tool-egress-classification`, `skin-runtime` — expect PASS.
- [ ] **Step 5: Commit** `feat(viral): radar loop running the Viral Engine skin into draft outbox, admin settings routes`.

### Task 8: 72-hour dry-run report

**Files:**
- Create: `scripts/viral-dryrun-report.mjs`
- Test: `test/viral-dryrun-report.test.js`

**Interfaces:**
- Consumes: `radar_signals`, `distribution_runs` (`mode='auto'`), the YouTube source (Task 3) for "first top-creator post" times.
- Produces CLI: `node scripts/viral-dryrun-report.mjs --hours 72 [--out file.json]` printing: topics detected; topics that later reached ≥ N YouTube uploads (N=5, "peaked"); of those, how many we flagged before the first top-creator upload and the **median lead minutes**; false alarms (flagged ≥ threshold, never peaked within 48 h); drafts made; gate pass rates; blocked counts.

- [ ] **Step 1: Write the failing test** on a synthetic DB with known timestamps: lead minutes median computed correctly (e.g. leads 30, 50, 90 ⇒ 50); a never-peaked high-score topic counts as a false alarm.
- [ ] **Step 2: Run** `node scripts/run-tests.mjs test/viral-dryrun-report.test.js` — expect FAIL.
- [ ] **Step 3: Implement** the script (read-only DB queries; YouTube lookups budgeted to ≤ 1,000 units per report).
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Commit** `feat(viral): 72-hour dry-run report (lead time, false alarms, gate rates)`.
