# Media canvas, clip timeline and media providers: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a provider registry for media steps, an inpaint mask canvas with pixel-identical paste-back, and a clip timeline that generates and renders sequences, to Chandra-FRAYMUS.

**Architecture:** `server/media/providers/` holds a registry of provider instances (from `config/media-providers.json` or defaults from env) backed by five adapter types (local ComfyUI, worker, MCP, HTTP recipe, Hugging Face). Every step is a row in a new `media_jobs` table, run by a small queue (one local GPU job at a time, one render at a time, two remote jobs). `server/media/inpaint.js` and `server/media/timeline.js` build on it; the client gets `InpaintCanvas` and a `Timeline` tab in `MediaPanel`.

**Tech Stack:** Node 20+ ESM, Express, better-sqlite3 (`server/db.js`), sharp 0.35, ffmpeg/ffprobe via `child_process`, React 19 (Vite), `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-11-media-canvas-timeline-design.md`

## Global Constraints

- Work only in worktree `F:\Fraymus-Skill-Lab\chandra-fraymus\.claude\worktrees\media-canvas-timeline` (branch `feat/media-canvas-timeline`). Never edit the live checkout, never restart the live server, never take `D:\Models\fraymus\gpu.lock`.
- Scratch files and logs: `F:\Claude-Work\chandra-media-canvas-timeline\`. Never `%TEMP%` or the scratchpad (tests use `mkdtemp` under `os.tmpdir()` only via the existing `scripts/run-tests.mjs` private TEMP, which is the repo's own pattern).
- Capabilities are exactly `inpaint`, `t2v`, `i2v`, `music`, `voice`. `render` is not a capability; it runs with `provider_id: 'local-ffmpeg'`.
- Secrets: only `keyEnv` names live in config; values are read from `process.env` at call time; no key value, `keyEnv` name, endpoint URL or recipe file path appears in any API response, job row, error text or log line.
- Local GPU work runs inside `withGpuLease('media-providers', { purpose, ttlMs }, fn)`, heartbeats while polling, and calls ComfyUI `/free` before release. No large model downloads.
- Outbound provider URLs must be `https:` or `http:` to a private-LAN/loopback host. Download caps: image 30 MB, video 200 MB, audio 50 MB. Allowed MIME: `image/png|jpeg|webp`, `video/mp4|webm`, `audio/mpeg|wav|x-wav|ogg|flac`.
- Inpaint identity: pixels outside the **painted** mask are identical to the base after decoding; feather (default 4 px) runs inward only.
- Tests: `node:test` + `node:assert/strict` in `test/*.test.js`; run with `node scripts/run-tests.mjs test/<file>`; set `process.env.CHANDRA_DATA_DIR` to an `mkdtemp` folder before dynamic import; skip ffmpeg tests with `{ skip: !ffmpeg && 'ffmpeg missing' }`.
- New POST routes get the `run` scope by default (`server/mcp/auth.js` `apiScopeFor`); no new admin routes in this build.
- Public repo: commit only `config/media-providers.example.json` and `config/media-recipes/*.example.json`; add `config/media-providers.json` and non-example recipes to `.gitignore`.
- Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Provider returns an image of a different size or aspect ratio** than the base → result is resized to the base size before compositing; identity still holds outside the mask. Test in Task 7.
2. **Server restarts while jobs run** → rows left `queued`/`running` become `failed` with error `server restarted`, and their timeline clips show failed, not stuck. Test in Task 1.
3. **A provider error message echoes the API key or URL** (e.g. `401 for https://x?key=SECRET`) → stored and returned error is redacted. Test in Task 1 (`redact`) and Task 5 (http adapter).
4. **Rendering a timeline whose clips have different sizes, frame rates or no audio track** → output has the timeline's size/fps, a continuous audio track, and the summed effective length within 0.1 s. Test in Task 9.
5. **Mask uploaded at a different size than the image** (the canvas works at display scale) → server rescales the mask to the image size with nearest-neighbour before thresholding; a mismatched aspect ratio (>1 % off) is refused with 400. Test in Task 7.

---

### Task 1: `media_jobs` table, job store and secret redaction

**Files:**
- Modify: `server/db-migrate.js` (add table)
- Create: `server/media/providers/jobs.js`, `server/media/providers/secrets.js`
- Test: `test/media-providers-jobs.test.js`

**Interfaces:**
- Produces (`jobs.js`):
  - `createJob({ capability, providerId, input, parentId = null, timelineClipId = null }) -> { id, ... }` (id = `mj_` + 12 hex)
  - `updateJob(id, patch)` where patch keys ⊂ `status, progress, stage, output, error`; `output` stored as JSON; `error` passed through `redact()`.
  - `getJob(id) -> Job | null`, `listJobs(ids: string[]) -> Job[]`. `Job = { id, capability, providerId, status, progress, stage, input, output, error, parentId, timelineClipId, createdAt, updatedAt }`.
  - `enqueue(job, runFn, { lane })` where `lane ∈ 'gpu' | 'cpu' | 'remote'`; concurrency gpu 1, cpu 1, remote `Number(process.env.CHANDRA_MEDIA_REMOTE_JOBS) || 2`. `runFn(ctx)` gets `{ jobId, onProgress(stage, p), signal }`; resolves output → status `done`, progress 1; throws → `failed`.
  - `cancelJob(id) -> boolean` (aborts the signal; queued → `cancelled` immediately; running → `cancelled` when runFn settles).
  - `closeStaleJobs()` called once at module load: `queued|running` → `failed`, error `server restarted`.
- Produces (`secrets.js`): `keyFor(instance) -> string | null` (reads `process.env[instance.keyEnv]`), `redact(text, extra: string[] = []) -> string` (replaces every configured key value, any `keyEnv` name, `Bearer <token>`, `key=`/`token=` query values, and `https?://` URLs with `[redacted]`), `registerSecretSource(fn: () => string[])`.

- [ ] **Step 1: Write the failing tests**
  - `creates, updates and lists jobs`: create → status `queued`, progress 0; `updateJob(id,{status:'running',progress:0.5,stage:'sampling'})` → `getJob` reflects it; `listJobs([a,b])` returns both in input order.
  - `gpu lane runs one at a time`: enqueue three gpu jobs whose runFn records start/end around a 30 ms wait → no overlap; three remote jobs with cap 2 → max 2 overlap.
  - `closeStaleJobs marks running rows failed`: insert a `running` row directly, call `closeStaleJobs()` → status `failed`, error `server restarted`.
  - `cancel a queued job`: gpu lane busy, second job cancelled → status `cancelled`, its runFn never called.
  - `redact strips keys, key names, bearer tokens and urls`: with `process.env.TEST_KEY='sk-abc123'` and a registered source returning `['TEST_KEY']`, `redact('401 sk-abc123 TEST_KEY Bearer xyz https://h/v1?key=sk-abc123')` contains none of `sk-abc123`, `TEST_KEY`, `xyz`, `https://`.
  - `updateJob error is redacted`: error text with the key value is stored without it.

- [ ] **Step 2: Run to verify failure** — `node scripts/run-tests.mjs test/media-providers-jobs.test.js` → FAIL (module not found).
- [ ] **Step 3: Implement** the table in `db-migrate.js` (columns per spec §2, plus index on `timeline_clip_id`), then `jobs.js` and `secrets.js` with the signatures above. Queue: one in-memory array + running count per lane.
- [ ] **Step 4: Run to verify pass** — same command → all PASS.
- [ ] **Step 5: Commit** — `feat(media): media_jobs table, lane queue and secret redaction`.

### Task 2: Provider registry and `GET /api/media/providers`

**Files:**
- Create: `server/media/providers/registry.js`, `server/media/providers/routes.js`, `config/media-providers.example.json`
- Modify: `server/runtime.js` (call `installMediaProviderRoutes(app)` beside `installImageRoutes(app)` at line ~512), `.gitignore`, `.env.example`
- Test: `test/media-providers-registry.test.js`

**Interfaces:**
- Consumes: `keyFor`, `registerSecretSource` (Task 1).
- Produces (`registry.js`):
  - `CAPABILITIES = Object.freeze(['inpaint','t2v','i2v','music','voice'])`
  - `registerAdapter(type, adapter)`; adapter contract per spec §1: `{ capabilities(instance) -> string[], status(instance) -> Promise<{ready, why}>, run(instance, capability, input, ctx) -> Promise<{ files: [{ path, mime }], meta }> }`.
  - `loadProviders({ path = process.env.CHANDRA_MEDIA_PROVIDERS || 'config/media-providers.json', env = process.env } = {}) -> Instance[]`; validates `id` (`/^[a-z0-9][a-z0-9-]{0,40}$/`, unique), `type` registered, capabilities ⊂ `CAPABILITIES`. Invalid entries are skipped with a console warning naming only the id.
  - Defaults when the file is missing: `{ id:'local-sdxl', type:'local', capabilities:['inpaint'] }` if `CHANDRA_STUDIO_DIR` or `COMFYUI_URL` is set; one `{ id: 'worker-<name>', type:'worker', worker:<name> }` per `parseWorkers(env.CHANDRA_WORKERS)` entry.
  - `listProviders(capability?) -> Promise<[{ id, type, capabilities, ready, why }]>` (status cached 15 s; ready first, then by config order).
  - `pickProvider(capability, preferredId?) -> Promise<Instance>`; throws `code:'no_provider'` (message lists ready ids) when none ready or preferred is not ready/unknown.
  - `resetRegistry()` for tests.
- Produces (`routes.js`): `installMediaProviderRoutes(app)` with `GET /api/media/providers?capability=`; later tasks add routes to the same function.

- [ ] **Step 1: Write the failing tests** with a fake adapter type `fake` registered in the test:
  - `loads config and skips invalid entries` (bad id, unknown type, bad capability → skipped, valid kept).
  - `builds defaults from env when the file is missing` (`COMFYUI_URL` set + `CHANDRA_WORKERS='home=http://10.0.0.5:8790'` → ids `local-sdxl`, `worker-home`).
  - `list output never contains secrets`: instance `{id:'x',type:'fake',keyEnv:'SECRET_ENV',endpoint:'https://a.example/v1'}` with env set → `JSON.stringify(await listProviders())` contains none of `SECRET_ENV`, the value, `a.example`.
  - `pickProvider prefers the requested ready provider, else first ready, else throws no_provider`.
  - `GET /api/media/providers?capability=inpaint` over an express app on port 0 returns only inpaint providers.
- [ ] **Step 2: Run** `node scripts/run-tests.mjs test/media-providers-registry.test.js` → FAIL.
- [ ] **Step 3: Implement** `registry.js`, `routes.js`, the example config (the five entries from spec §1), `.gitignore` lines `config/media-providers.json` and `config/media-recipes/*` with `!config/media-recipes/*.example.json`, and `.env.example` lines `# HF_TOKEN=`, `# GEMINI_API_KEY=`, `# CHANDRA_MEDIA_PROVIDERS=config/media-providers.json`, `# CHANDRA_MEDIA_REMOTE_JOBS=2`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** — `feat(media): provider registry and providers route`.

### Task 3: Local ComfyUI adapter (inpaint)

**Files:**
- Modify: `server/media/studio.js` (export `comfyFree`, add `runComfyGraph`)
- Create: `server/media/providers/adapters/local-comfy.js`
- Test: `test/media-provider-local.test.js`

**Interfaces:**
- Produces (`studio.js`): `export async function runComfyGraph(graph, { uploads = {}, owner, timeoutMs, onProgress }) -> Buffer` — uploads each `{ name: Buffer }` via ComfyUI `POST /upload/image` (multipart `image`, `overwrite=true`), posts `/prompt`, polls `/history/:id` every 2 s calling `heartbeatGpuLease(owner, …)` and `onProgress('rendering', p)`, fetches the first output image via `/view`, returns its bytes. Must be called inside a lease. Also `export { comfyFree }`.
- Produces (`local-comfy.js`): adapter `type: 'local'`, `capabilities(i) = i.capabilities ?? ['inpaint']`, `status()` = ready when `studioInstalled()` reports the checkpoint present (or `COMFYUI_URL` answers `/system_stats`), else `{ready:false, why:'ComfyUI or checkpoint missing'}`. `run(i, 'inpaint', input, ctx)` builds the graph below, runs it under `ctx.lease ?? withGpuLease` with owner `'media-providers'`, calls `comfyFree()` in `finally`, writes PNG to `ctx.outDir`, returns `{ files:[{path, mime:'image/png'}], meta:{ seed, steps, cfg, checkpoint } }`.
- `inpaintGraph({ imageName, maskName, prompt, negative, seed, steps = 28, cfg = 6.5, strength = 0.85, checkpoint })` (exported for the test): `CheckpointLoaderSimple` → `LoadImage`(image) + `LoadImageMask`(mask, channel `red`) → `VAEEncode` → `SetLatentNoiseMask` → `KSampler`(denoise = strength, `dpmpp_2m`/`karras`) → `VAEDecode` → `SaveImage` prefix `chandra-inpaint`. Same shape as `scripts/worker/chandra_worker.py:334-368`.

- [ ] **Step 1: Write the failing tests** using a fake ComfyUI (express on port 0, `COMFYUI_URL` pointed at it): records `/upload/image` names, accepts `/prompt`, returns a finished `/history/:id` on the second poll, serves a 64×64 PNG on `/view`, records `/free`.
  - `inpaintGraph wires mask into SetLatentNoiseMask with denoise = strength`.
  - `run uploads image and mask, returns a png and frees ComfyUI` (fake lease `ctx.lease = (o, opts, fn) => fn()`; assert `/free` called once even when `/history` reports an error in a second case).
  - `status not ready when ComfyUI does not answer`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement** per the interfaces; reuse `notePromptJob`/`notePromptFile` like `runWorkflow`.
- [ ] **Step 4: Run** → PASS; also run `node scripts/run-tests.mjs test/studio-jobs-list.test.js` → still PASS.
- [ ] **Step 5: Commit** — `feat(media): local ComfyUI inpaint adapter`.

### Task 4: Worker adapter

**Files:**
- Create: `server/media/providers/adapters/worker.js`
- Test: `test/media-provider-worker.test.js`

**Interfaces:**
- Consumes: `workersStatus`, `runOnWorker` (`server/media/workers.js`), `inpaintInput(prefill, hole, pw, ph)` (`server/media/looks/index.js:390`).
- Produces: adapter `type:'worker'`. `capabilities(i)` maps the worker's reported kinds: `inpaint→inpaint`, `i2v→i2v`, `video→t2v`, `music→music`. `status(i)` = that worker's `/health` ready flags via `workersStatus()`. `run` maps normalized input → worker spec (`inpaint`: RGBA file from `inpaintInput` with hole = mask; `i2v`: `{prompt, seconds}` + image file; `t2v`: `{prompt, seconds}`; `music`: `{prompt, seconds}`), forwards `ctx.onProgress`, passes `ctx.signal` abort to `cancelOnWorker`, returns outputs as files with MIME from extension. Accept `deps = { workersStatus, runOnWorker, cancelOnWorker }` as a second export `createWorkerAdapter(deps)` for tests.

- [ ] **Step 1: Write the failing tests** with stand-in deps: `maps worker kinds to capabilities`, `inpaint sends an RGBA input whose alpha is 0 inside the mask`, `progress is forwarded`, `abort calls cancelOnWorker`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** — `feat(media): worker adapter`.

### Task 5: HTTP recipe engine and Hugging Face adapter

**Files:**
- Create: `server/media/providers/recipe.js`, `server/media/providers/fetch-safe.js`, `server/media/providers/adapters/http.js`, `server/media/providers/adapters/hf.js`, `config/media-recipes/gemini-veo.example.json`, `config/media-recipes/replicate.example.json`
- Test: `test/media-provider-http.test.js`

**Interfaces:**
- Produces (`fetch-safe.js`): `assertProviderUrl(url)` (https, or http to loopback/RFC1918/`.local`; else throws `code:'bad_url'`); `downloadCapped(url|Response, { kind: 'image'|'video'|'audio', outDir, headers }) -> { path, mime, bytes }` enforcing the caps and MIME list from Global Constraints.
- Produces (`recipe.js`): `fillTemplate(value, vars)` replacing `{{name}}` in strings recursively (vars: `key`, `prompt`, `negative`, `seconds`, `seed`, `width`, `height`, `image_b64`, `mask_b64`, `image_mime`); `runRecipe(recipe, vars, { outDir, kind, onProgress, signal, fetchImpl = fetch }) -> { files, meta }`.
  - Recipe shape: `{ request: { url, method = 'POST', headers, body }, response: { type: 'binary' } | { type: 'json', resultPath } | { type: 'poll', idPath, pollUrl, intervalMs = 3000, timeoutMs = 900000, doneWhen: { path, equals }, failWhen?: { path, equals }, resultPath, progressPath? } }`. `resultPath` (dot path, `[0]` allowed) points at either a URL (downloaded via `downloadCapped`) or base64 data (`data:` URI or raw).
- Produces (`http.js`): adapter `type:'http'`; instance has `recipe` (path under `config/media-recipes/`, resolved and contained) or inline `recipes: { <capability>: {...} }`; `status` = ready when the recipe loads and `keyFor(i)` is set (or `keyEnv` absent). Errors pass through `redact`.
- Produces (`hf.js`): adapter `type:'hf'`; instance `{ endpoint, keyEnv: 'HF_TOKEN', mode: 'inference' | 'space', fn? }`. `inference`: POST JSON `{ inputs: prompt, parameters }` (image/mask as base64 in `parameters.image`/`parameters.mask_image` for inpaint) → binary. `space`: Gradio `POST {endpoint}/call/{fn}` `{ data: [...] }` → `event_id` → `GET {endpoint}/call/{fn}/{event_id}` SSE; take the last `event: complete` data's first file url and download it. Implemented as built-in recipes fed to `runRecipe` where possible.

- [ ] **Step 1: Write the failing tests** against a fake API (express on 127.0.0.1, port 0):
  - `fillTemplate substitutes nested strings and leaves others`.
  - `binary recipe saves the returned png`.
  - `poll recipe waits until doneWhen, reports progress, downloads resultPath url`.
  - `failWhen surfaces a redacted error` (fake returns `{"error":"bad key sk-test-1"}` with `TEST_HTTP_KEY=sk-test-1`) → thrown message lacks `sk-test-1`.
  - `refuses public http urls and oversize or wrong-mime downloads` (`http://8.8.8.8/x` → `bad_url`; 31 MB image → refused; `text/html` → refused).
  - `hf space mode reads the SSE complete event and downloads the file`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** — `feat(media): http recipe and Hugging Face adapters`.

### Task 6: MCP adapter and raw tool call

**Files:**
- Modify: `server/mcp/client.js` (add `callServerTool`)
- Create: `server/media/providers/adapters/mcp.js`
- Test: `test/media-provider-mcp.test.js`

**Interfaces:**
- Produces (`client.js`): `export async function callServerTool(server, tool, args, { timeoutMs = 600_000 } = {}) -> rawResult` — finds the registered tool with `_mcpServer === server && _mcpTool === tool`; HTTP: same POST as the wrapper at `client.js:84-95` but returns `data.result` unformatted; stdio: `stdioClients.get(server).request('tools/call', …)`. Throws `code:'mcp_unknown_tool'` when not mounted.
- Produces (`mcp.js`): adapter `type:'mcp'`; instance `{ server, tools: { <capability>: <toolName> }, fileArg: 'base64' | 'path' = 'base64', argMap?: { <ourField>: <theirField> } }`. `capabilities(i) = Object.keys(i.tools)`; `status` = ready when `mcpServers()` shows the server connected and the tool listed. `run` builds args (files as base64 strings or `/media/<name>` paths), calls `callServerTool`, then saves result content items: `type:'image'|'audio'` (`data` base64 + `mimeType`) → files; `type:'resource'` with `blob` → file; `type:'resource_link'`/text containing an `https` URL → `downloadCapped`. `isError: true` → throws with redacted text.
- Accept `createMcpAdapter({ callServerTool, mcpServers })` for tests.

- [ ] **Step 1: Write the failing tests**: `saves image content items as files`, `downloads a resource link`, `isError becomes a redacted error`, `capabilities come from the tools map`; plus one test of `callServerTool` against a fake HTTP MCP server mounted via `initMcp` with a temp config (tools/list returns one tool; tools/call returns an image item) asserting the raw result keeps `data`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; also `node scripts/run-tests.mjs test/mcp-client*.test.js` → still PASS.
- [ ] **Step 5: Commit** — `feat(media): MCP adapter with raw tool results`.

### Task 7: Inpaint service, versions and routes

**Files:**
- Create: `server/media/inpaint.js`
- Modify: `server/media/providers/routes.js`
- Test: `test/media-inpaint.test.js`

**Interfaces:**
- Consumes: `pickProvider`, `getAdapter` (Task 2), `createJob`/`enqueue`/`updateJob` (Task 1), `noteMedia` (`media-meta.js:63`), `MEDIA_DIR` from `image-engine.js`.
- Produces:
  - `prepareMask(maskPng: Buffer, width, height) -> { hard: Uint8Array /*0|1 per pixel*/, png: Buffer }` — rescales with nearest-neighbour to `width×height`; refuses (`code:'mask_size'`) when aspect differs > 1 %; threshold at 128 on luminance; refuses an empty mask (`code:'mask_empty'`).
  - `featherInward(hard, width, height, radius = 4) -> Float32Array` weights in [0,1]: 0 outside the painted mask, ramping to 1 at `radius` px inside (distance to nearest outside pixel ÷ radius, clamped).
  - `composite(baseRaw, genRaw, weights, width, height, channels) -> Buffer` — `out = base*(1-w) + gen*w`, rounded; where `w === 0` copies base bytes exactly.
  - `startInpaint({ file, maskPng, prompt, negative, seed, strength, providerId, feather = 4 }) -> { jobId }` — resolves `file` inside `data/media` or `data/video` (refuse traversal, `code:'bad_file'`), grows the mask by 8 px for the provider (dilation) but composites with the painted mask, resizes the provider output to base size (`sharp().resize(w,h,{fit:'fill'})`), saves `<ts>-<hex>.png` plus `<same>.mask.png` into `data/media`, calls `noteMedia(name, 'inpaint', { parent: file, mask, prompt, provider, jobId })`, job output `{ file: name, url: '/media/<name>', parent: file }`. Runs on lane `gpu` for `local` providers, `remote` otherwise.
  - `versionsOf(file) -> { chain: [{ file, parent, prompt, createdAt }] /* root → … → file */, children: [...] }` from `media-meta`.
  - Routes: `POST /api/media/inpaint` (multer memory, field `mask`, ≤ 10 MB; fields `file, prompt, negative?, seed?, strength?, providerId?, feather?`) → `202 { jobId }`; `GET /api/media/versions/:file`. In the same task, add to `POST /api/media/jobs` (Task 8 creates it; if Task 8 is done first, edit there) the refusal for `capability:'inpaint'` → `400 { error: 'use /api/media/inpaint' }`.

- [ ] **Step 1: Write the failing tests** (fake adapter registered as provider `fake-inpaint` returning random-noise PNGs):
  - `pixels outside the painted mask are identical`: 96×64 random base, random blob mask, run `startInpaint`, wait for `done`; decode base and result with `sharp().raw()`; every pixel where mask = 0 is byte-equal; at least 90 % of pixels deep inside the mask differ.
  - `provider output of a different size is resized and identity still holds` (fake returns 200×100).
  - `featherInward is 0 outside, 1 at radius inside, monotonic between`.
  - `mask at display scale is rescaled; wrong aspect is refused with mask_size; empty mask refused`.
  - `path traversal file is refused` (`../chandra.db`).
  - `versions chain links parent to child across two passes`.
  - `POST /api/media/inpaint returns 202 and a job id`; `POST /api/media/jobs` with `inpaint` → 400.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** — `feat(media): inpaint with pixel-identical paste-back and versions`.

### Task 8: Generic jobs routes

**Files:**
- Modify: `server/media/providers/routes.js`
- Create: `server/media/providers/run.js`
- Test: `test/media-providers-routes.test.js`

**Interfaces:**
- Produces (`run.js`): `startStep({ capability, providerId, input, timelineClipId = null }) -> { jobId }` — validates capability ∈ `t2v|i2v|music|voice` (inpaint refused here too), validates inputs (`prompt` ≤ 2000 chars; `seconds` 1–30 for video, 1–240 music; `image` resolves inside `data/media`/`data/video`), picks provider, creates job, enqueues on lane `gpu` (local) or `remote`, moves output files into `data/video` (video), `data/media` (image) or `data/media/audio` with generated names, job output `{ files: [{ file, url, mime }] }`, publishes `publish('media', 'system.media', { id, status, progress })` on changes.
- Routes: `POST /api/media/jobs` `{ capability, providerId?, input }` → `202 { jobId }` (400 on validation, 409 `no_provider` with the ready list); `GET /api/media/jobs/:id`; `GET /api/media/jobs?ids=a,b` (≤ 50 ids); `POST /api/media/jobs/:id/cancel`.

- [ ] **Step 1: Write the failing tests**: `t2v job runs on the fake provider and lands in data/video`, `unknown provider → 409 with ready list`, `seconds out of range → 400`, `ids query returns jobs in order`, `cancel marks cancelled`, `job JSON never contains keyEnv or endpoint`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** — `feat(media): generic media job routes`.

### Task 9: Timeline store, render and routes

**Files:**
- Modify: `server/db-migrate.js` (tables `timelines`, `timeline_clips` per spec §4)
- Create: `server/media/timeline.js`, `server/media/timeline-render.js`, `server/media/timeline-routes.js`
- Modify: `server/runtime.js` (install timeline routes beside the provider routes)
- Test: `test/media-timeline.test.js`, `test/media-timeline-render.test.js`

**Interfaces:**
- Consumes: `startStep`, `getJob`, `enqueue` (lane `cpu`), `videoInputPath` (`video-engine.js:72`), `probeMedia` (`conform.js:22`).
- Produces (`timeline.js`):
  - `createTimeline({ title, width = 1280, height = 720, fps = 24 }) -> Timeline`; `getTimeline(id) -> { ...Timeline, clips: Clip[] /* by position */ }`; `updateTimeline(id, patch)`; `deleteTimeline(id)`; `listTimelines()`.
  - `addClip(timelineId, { source: 'file'|'job', file?, spec?, trimIn = 0, trimOut?, duration?, fit = 'trim', note? }) -> Clip`; `updateClip(id, patch)`; `deleteClip(id)` (re-packs positions); `reorderClips(timelineId, order: string[])` (must be a permutation of the timeline's clip ids, else `code:'bad_order'`).
  - `effectiveLength(clip, sourceSeconds) -> number` = `duration ?? ((trimOut ?? sourceSeconds) - trimIn)`, clamped ≥ 0.1.
  - `generateClip(clipId) -> { jobId }` — calls `startStep({ capability: spec.capability, providerId: spec.providerId, input: spec, timelineClipId })`; when the job finishes `done`, sets the clip's `file` (hook via a job-finished listener exported from `jobs.js`: `onJobFinished(fn)`, add it in this task).
  - Clip status for the client: `clipStatus(clip) -> { state: 'ready'|'queued'|'running'|'failed'|'needs-generate', progress, error }`.
- Produces (`timeline-render.js`): `buildRenderArgs(timeline, clipsWithProbe, outPath) -> string[]` (pure; ffmpeg args: one input per clip with `-ss trimIn -t len` for `fit:'trim'`; per-clip filter `scale=W:H:force_original_aspect_ratio=decrease,pad=W:H:(ow-iw)/2:(oh-ih)/2,fps=FPS,format=yuv420p,setsar=1`; `fit:'pad'` adds `tpad=stop_mode=clone:stop_duration=<missing>`; `fit:'speed'` adds `setpts=<factor>*PTS` and `atempo` chain; clips without audio get `anullsrc` of matching length; `concat=n=N:v=1:a=1`; `-c:v libx264 -crf 20 -c:a aac -movflags +faststart`); `renderTimeline(id) -> { jobId }` — refuses (`code:'clips_missing'`, lists clip ids) if any clip has no file; runs on lane `cpu` with `providerId:'local-ffmpeg'`, capability `render`; verifies output length with `probeMedia` within 0.1 s of the summed lengths; output `{ file, url: '/video/<file>' }`. `thumbnailFor(file) -> path` caches first-frame JPEG in `data/video/.thumbs/<file>.jpg`.
- Routes (`timeline-routes.js`, `installTimelineRoutes(app)`): `GET/POST /api/timelines`, `GET/PATCH/DELETE /api/timelines/:id`, `POST /api/timelines/:id/clips`, `PATCH/DELETE /api/timeline-clips/:id`, `POST /api/timelines/:id/clips/reorder`, `POST /api/timeline-clips/:id/generate`, `POST /api/timelines/:id/render`, `GET /api/timeline-clips/:id/thumb`.

- [ ] **Step 1: Write the failing tests**
  - `media-timeline.test.js`: `clips keep order and reorder needs a permutation`, `delete re-packs positions`, `effectiveLength rules`, `generateClip fills file when the job finishes` (fake t2v provider), `render refuses when a clip has no file`, `failed job shows clip state failed` and `restart-closed job shows failed`, `routes round-trip a timeline`.
  - `media-timeline-render.test.js` (`skip: !ffmpeg`): make two synthetic clips with ffmpeg `testsrc` — 2 s 640×360@30 with a sine audio track and 3 s 320×240@25 without audio; timeline 1280×720@24 with clip 1 trimmed to 1.5 s and clip 2 `fit:'pad'` duration 4 s; render → `probeMedia` reports 1280×720, an audio stream, duration 5.5 ± 0.1 s. Also `buildRenderArgs is deterministic` (snapshot of args for a fixed input).
- [ ] **Step 2: Run** both → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** — `feat(media): clip timeline with generate and ffmpeg render`.

### Task 10: Fleet tools

**Files:**
- Create: `server/media/providers/tools.js`
- Modify: `server/app.js` (add `addFleetTools(createMediaProviderTools());` in the list at line ~469)
- Test: `test/media-provider-tools.test.js`

**Interfaces:**
- Produces: `createMediaProviderTools() -> Tool[]` with `media.providers` (`{ capability? }` → list), `media.inpaint` (`{ file, maskFile, prompt, providerId? }` — `maskFile` is a PNG already in `data/media`; calls `startInpaint`), `media.timeline.render` (`{ timelineId }`), `media.job` (`{ id }` → job). Same tool object shape as `createLooksTools()` (name, group `'media'`, description, parameters JSON Schema, `execute({ args })`).
- Card budget: `media.inpaint` and `media.timeline.render`-triggered generation call `assertCardBudget()` (`server/intelligence/card-ledger.js:142`) before starting, like other agent media tools; card time itself is already recorded by `withGpuLease` (`gpu-lease.js`) and `runOnWorker`.
- [ ] **Step 1: Failing tests**: tool names and schemas; `assertCardBudget` throwing stops `media.inpaint` before a job is created; `media.inpaint` goes through `startInpaint` (identity holds, reuse Task 7 fake); `media.providers` output has no secrets.
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS.
- [ ] **Step 5: Commit** — `feat(media): fleet tools for providers, inpaint and timeline render`.

### Task 11: Inpaint canvas (client)

**Files:**
- Create: `client/src/panels/media/inpaintCanvas.js` (pure helpers), `client/src/panels/media/InpaintCanvas.jsx`
- Modify: `client/src/panels/MediaPanel.jsx` (an "Edit region" button on image items in `RecentFiles`/`MediaView` opening `InpaintCanvas`), `client/src/panels/CreationStudio.jsx` (same button on image outputs, `CreationStudio.jsx:311-314`)
- Test: `test/media-inpaint-canvas.test.js`

**Interfaces:**
- Consumes: `POST /api/media/inpaint`, `GET /api/media/jobs/:id`, `GET /api/media/versions/:file`, `GET /api/media/providers?capability=inpaint`; image URLs via the existing `viewUrl()` shelf route.
- Produces (`inpaintCanvas.js`): `createStrokeHistory() -> { push(stroke), undo(), redo(), strokes(), canUndo, canRedo }`; `strokeToSegments(points, size)`; `fitScale(imgW, imgH, boxW, boxH) -> number`; `maskBlobSize(imgW, imgH, maxSide = 2048) -> { w, h }` (keeps aspect, so the server's 1 % check passes); `splitClip(x, width) -> number` for the before/after slider (clamped 0–1).
- `InpaintCanvas({ file, onClose, onResult })`: image canvas + mask canvas (red at 45 % alpha), brush size 4–200 px, eraser, clear, Ctrl+Z / Ctrl+Shift+Z, prompt, negative, strength 0.3–1 (default 0.85), provider select (ready first; disabled entries show `why`), Run → POST multipart with the mask exported at `maskBlobSize` (white on black), polls the job every 2 s showing `stage` and a progress bar, then shows the result with a version strip (`Undo pass` = make parent current; nothing deleted) and a before/after split slider plus hold-Space to see the parent.
- [ ] **Step 1: Failing tests** for the helpers: undo/redo order, `maskBlobSize(4000, 3000)` → `{ w: 2048, h: 1536 }`, `fitScale` letterbox, `splitClip` clamps.
- [ ] **Step 2–4:** run → FAIL, implement helpers and component, run → PASS; `npm run build` in `client/` succeeds.
- [ ] **Step 5: Commit** — `feat(client): inpaint canvas with undo and before/after`.

### Task 12: Timeline tab (client)

**Files:**
- Create: `client/src/panels/media/timeline.js` (pure helpers), `client/src/panels/media/TimelineTab.jsx`
- Modify: `client/src/panels/MediaPanel.jsx` (`TABS` gains `['timeline', 'Timeline', '#22d3ee']`; render `TimelineTab`)
- Test: `test/media-timeline-client.test.js`

**Interfaces:**
- Consumes: Task 9 routes, `GET /api/media/jobs?ids=`, `GET /api/media/providers?capability=t2v|i2v`.
- Produces (`timeline.js`): `moveItem(list, fromIndex, toIndex) -> list`; `totalLength(clips) -> seconds` (uses `effectiveLength` semantics; clips without a known length count their `spec.seconds`); `formatTime(s) -> 'm:ss'`; `cardWidth(len, total, minPx = 90, trackPx) -> px`; `activeJobIds(clips) -> string[]` (queued/running).
- `TimelineTab`: project select + New; header with size/fps/total and Render; clip strip (HTML5 drag-and-drop, order saved on drop via reorder route; width ∝ length; thumbnail from `/api/timeline-clips/:id/thumb`; status chip + progress bar, polled every 2 s while `activeJobIds` is non-empty); `+ Add` (pick an existing video from `/api/media/outputs`-style list of `data/video`, or new generation spec); selected-clip editor (prompt, capability t2v/i2v, start image, provider, seconds, trim in/out, duration, fit, preview `<video>` limited to trim range, Generate, Replace file); rendered outputs listed below with links via `viewUrl`. Layout as the sketch in spec §4.
- [ ] **Step 1: Failing tests** for the helpers (`moveItem` both directions, `totalLength` mixes files and specs, `formatTime(83) === '1:23'`, `activeJobIds`).
- [ ] **Step 2–4:** run → FAIL, implement, run → PASS; `npm run build` in `client/` succeeds.
- [ ] **Step 5: Commit** — `feat(client): clip timeline tab`.

### Task 13: Real local check, demo notes, full suite

**Files:**
- Create: `F:\Claude-Work\chandra-media-canvas-timeline\DEMO.md`, `F:\Claude-Work\chandra-media-canvas-timeline\real-check.log`
- Modify: `docs/superpowers/specs/2026-12-11-media-canvas-timeline-design.md` (a short "Built" note with the demo path)

- [ ] **Step 1: Full suite** — `npm test` in the worktree (background; ~minutes). Compare failures with master's known failures; any new failure is fixed before going on.
- [ ] **Step 2: Real local inpaint (Vaughn's option a).** Check `GET http://127.0.0.1:8787/api/media/gpu` shows no lease and `GET http://127.0.0.1:11434/api/ps` lists no models; if either is busy, skip and say so. Otherwise start a second server from the worktree (`CHANDRA_DATA_DIR=F:\Claude-Work\chandra-media-canvas-timeline\data`, `PORT=8797`, `CHANDRA_NO_LOOPS=1`), copy one existing image from the live `data/media` into that data dir, POST `/api/media/inpaint` with a hand-made mask using provider `local-sdxl`, wait for `done`, verify identity outside the mask with a short sharp script saved in `F:\Claude-Work\chandra-media-canvas-timeline\`, stop the second server, confirm `nvidia-smi` shows ComfyUI freed. Log everything to `real-check.log`.
- [ ] **Step 3: Write DEMO.md**: how to try inpaint (Media → Images → Edit region) and the timeline (Media → Timeline → add two existing clips → trim → Render) on a worktree server, how to add a Hugging Face or Gemini provider (`.env` key + config entry + recipe), and what was and was not verified.
- [ ] **Step 4: Commit** — `docs: demo path and real-check notes for media canvas and timeline`. Do not merge or push.
