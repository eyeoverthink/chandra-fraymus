# Media canvas, clip timeline and media providers: design

Date: 2026-12-11. Branch `feat/media-canvas-timeline` (worktree `.claude/worktrees/media-canvas-timeline`). Status: draft, waiting for Vaughn's approval.

## Intent

Vaughn makes animated agent projects in Chandra. He wants two tools on the Media tab:

1. **Mask editing (inpaint).** On a generated image, paint over the part to change, write what it should become, and run a pass that regenerates only that region. Everything outside the mask stays pixel-identical. The tool has undo and a before/after compare.
2. **Clip timeline.** Put clips in order for a project, drag to reorder, trim, set durations, see each clip's generation status and progress, and render the sequence to one video.

Every generation step (image inpaint, text-to-video, image-to-video, music, voice) picks its backend from a **provider list**. No backend is hard-wired. Gemini (Omni Flash video, Lyria, Live API voice, Nano Banana) is an example of a possible provider, not a requirement.

Why now: fraymus-home, which holds the only worker GPU (the existing SDXL inpaint and Wan 2.2 paths), leaves the weekend of 2026-12-12. Chandra stays on this PC with an 8 GB RTX 3070 shared with the live server's model. Media work has to be able to run on the local card, on someone else's GPU (HTTP, Hugging Face, MCP), or on a future worker. Which one is a setting, not code.

## Goals

- A provider registry for media steps, with five adapter types: `local` (ComfyUI on this PC), `worker` (existing `CHANDRA_WORKERS`), `mcp` (any mounted MCP server tool), `http` (a user-described HTTP API), `hf` (Hugging Face Inference endpoint or Space).
- One persisted job table for media steps with status, progress, provider used, inputs and outputs. The canvas and the timeline both read it.
- An inpaint canvas in the client, opened from any image on the Media tab's Images list and from Creation Studio outputs.
- Version chain and undo for inpaint passes. Unmasked pixels are guaranteed identical by a server-side composite, never by trusting the backend.
- A timeline (project → ordered clips) on a new Media tab "Timeline", with generate-a-clip, trim, duration, reorder and render.
- API keys stay in `.env` on the server. The browser never sees a key, a key's name in a way that leaks it, or a provider URL with a key in it.

## Non-goals

- No new local video model. Wan 2.2 at 14B does not fit 8 GB. A local video adapter can be added later once Vaughn approves a model download (for example Wan 2.2 TI2V-5B with offload). Until then the local provider simply does not list `t2v`/`i2v`.
- No multi-track editing (no overlaid audio tracks, transitions beyond a cut and an optional crossfade, titles). One video track, plus one optional music bed per timeline.
- No streaming/live voice (Gemini Live API style). Voice is a "text in, audio file out" step here.
- Not replacing Looks, Make or the cartoon pipeline. They keep their own paths. Moving them onto the registry is a later, separate change.

## Anti-goals (would be a failure even if it "works")

- An inpaint result that shifts, recolours or resamples pixels outside the mask.
- Any provider secret reaching the browser, a log line, a job row or a receipt.
- Local generation that runs without the GPU lease, or leaves ComfyUI holding VRAM after the job, starving the live server's model.
- A provider choice baked into a route or a component (`if gemini ...`).
- A demo that only works with a mocked backend. The registry must run a real local ComfyUI inpaint end to end.

## Constraints

- Never edit the live checkout or restart the live server. Work only in this worktree. Scratch files and logs go in `F:\Claude-Work\chandra-media-canvas-timeline\`.
- Never take `D:\Models\fraymus\gpu.lock` (the worker's file lock). Local work uses the hub's `withGpuLease` (`server/media/gpu-lease.js`), heartbeats while polling, and calls ComfyUI `/free` before release (pattern in `server/media/studio.js:103-160`).
- Ask before any large model download. The local inpaint adapter uses a checkpoint already on disk (SDXL base or an SDXL inpaint checkpoint if present). It reports "not ready" rather than downloading.
- Respect the existing HTTP boundary (`server/local-http.js`), API scopes (`server/mcp/auth.js`: new POST routes get the `run` scope; registry config writes get `admin`), and the card budget (`assertCardBudget`, `recordCard`).
- Tests use `node:test` in `test/*.test.js`, run with `npm test` or `node scripts/run-tests.mjs <files>`, with `CHANDRA_DATA_DIR` pointed at a temp folder.
- `chandra-fraymus` is a public repo. No private endpoints or keys in committed config. Committed config is an `.example.json`.

## Approaches considered

- **A. Provider registry inside Chandra (picked by Vaughn).** One adapter per backend type behind a common contract. A config file lists provider instances and the env variable names of their keys. One `media_jobs` table.
- **B. Everything through MCP.** Each backend, including local ComfyUI, is an MCP server. Uniform, but MCP results drop images today (`server/mcp/client.js:45-52`), there is no progress channel, and local work gains a hop. Rejected.
- **C. Extend the inline pattern.** More branches beside each `pickWorker` call. Quickest, but it is the per-call-site choice that "any provider" is meant to remove. Rejected.

## Design

### 1. Provider registry (`server/media/providers/`)

Files:
- `registry.js`: loads provider instances, answers `list(capability)`, `get(id)`, `pick(capability, preferredId?)`, and `run(jobId, capability, input)`.
- `adapters/local-comfy.js`, `adapters/worker.js`, `adapters/mcp.js`, `adapters/http.js`, `adapters/hf.js`.
- `secrets.js`: resolves `keyEnv` names to values at call time, server-side only, and redacts them from any error text.

Capabilities (fixed set): `inpaint`, `t2v`, `i2v`, `music`, `voice`.

Adapter contract:

```js
{
  type: 'local' | 'worker' | 'mcp' | 'http' | 'hf',
  capabilities(instance) -> string[],        // what this instance can do
  status(instance) -> { ready, why },        // cheap, cached ~15 s
  run(instance, capability, input, ctx) -> { files: [{ path, mime }], meta }
  // ctx: { jobId, outDir, onProgress(stage, 0..1), signal }
}
```

Normalized inputs per capability:
- `inpaint`: `{ image: path, mask: path (white = repaint), prompt, negative?, seed?, strength? (0.3–1) }`
- `t2v`: `{ prompt, seconds, width?, height?, fps?, seed? }`
- `i2v`: `{ image: path, prompt, seconds, ... }`
- `music`: `{ prompt, seconds }`
- `voice`: `{ text, voice? }`

Provider instances come from `config/media-providers.json`, which is not committed (git-ignored), with `config/media-providers.example.json` committed. Example entries:

```json
[
  { "id": "local-sdxl", "type": "local", "capabilities": ["inpaint"] },
  { "id": "home-worker", "type": "worker", "worker": "fraymus-home" },
  { "id": "hf-flux-fill", "type": "hf", "capabilities": ["inpaint"],
    "endpoint": "https://api-inference.huggingface.co/models/<model>", "keyEnv": "HF_TOKEN" },
  { "id": "gemini-video", "type": "http", "capabilities": ["t2v", "i2v"],
    "keyEnv": "GEMINI_API_KEY", "recipe": "recipes/gemini-veo.json" },
  { "id": "my-mcp-video", "type": "mcp", "server": "fraymus-os",
    "tools": { "t2v": "make_video" } }
]
```

If the file is missing, the registry builds defaults from what exists today: `local-sdxl` when ComfyUI is configured (`CHANDRA_STUDIO_DIR`), and one `worker` instance per `CHANDRA_WORKERS` entry, whose capabilities map the worker kinds (`inpaint` → `inpaint`, `i2v` → `i2v`, `video` → `t2v`, `music` → `music`).

Adapter specifics:
- **local**: drives the ComfyUI that `studio.js` already supervises. It adds an SDXL inpaint workflow (VAEEncodeForInpaint or SetLatentNoiseMask, the same graph shape as `scripts/worker/chandra_worker.py:334-368`). Runs inside `withGpuLease('media-providers', …)`, heartbeats, calls `/free` after. `status` is "not ready" when ComfyUI or the checkpoint is missing.
- **worker**: wraps `pickWorker`/`runOnWorker` (`server/media/workers.js:153,176`), forwards `onProgress`, and maps the normalized input to the worker's spec (for inpaint it builds the RGBA input with `inpaintInput` from `looks/index.js:390`).
- **mcp**: calls one tool on a mounted server. Needs a small new export in `server/mcp/client.js`, `callServerTool(server, tool, args)`, returning the **raw** MCP result (not `formatMcpCallResult`). The adapter saves `image`/`audio` content items (base64) and `resource` links to `outDir`. Input files go as base64 or as a `/media/...` path, chosen per instance (`fileArg: "base64" | "path"`).
- **http**: a declarative **recipe** (JSON, no code) describes one HTTP API: request URL, method, header template (`Authorization: Bearer {{key}}`), body template with `{{prompt}}`, `{{image_b64}}` etc., then either a direct binary response or a poll loop (`pollUrl`, `doneWhen`, `resultPath`). Gemini, fal, Replicate and similar fit this without new code. Recipe files live in `config/media-recipes/` (examples committed, real ones git-ignored).
- **hf**: Hugging Face Inference API (task endpoints for image-to-image / inpainting, text-to-video) with `HF_TOKEN`, and Spaces via the Gradio HTTP API (`/call/<fn>` then the event stream). It is a specialized http adapter with built-in recipes for those two shapes.

Safety on outbound calls: `http`/`hf` URLs must be `https:` (or private-LAN `http:`, the same rule `parseWorkers` uses). Downloads are size-capped (e.g. 200 MB video, 30 MB image), MIME-checked (image/png|jpeg|webp, video/mp4|webm, audio/*), and written under `data/media` / `data/video` with generated names.

### 2. Media jobs (`media_jobs` table, `server/media/providers/jobs.js`)

```
media_jobs(id TEXT PK, capability, provider_id, status  -- queued|running|done|failed|cancelled
           progress REAL, stage TEXT, input_json, output_json, error TEXT,
           parent_id TEXT, timeline_clip_id TEXT, created_at, updated_at)
```

- Added in `server/db-migrate.js`. Rows left `running` at boot are marked `failed` with "server restarted", like the existing tables.
- A small in-process queue runs **local** jobs one at a time (one card). Remote jobs (worker, http, hf, mcp) may run in parallel up to a cap (default 2).
- Errors are stored redacted (keys stripped by `secrets.js`).
- `inpaint` never runs raw: `POST /api/media/jobs` refuses `capability: "inpaint"` (400, "use /api/media/inpaint"), and the `media.inpaint` fleet tool goes through `inpaint.js`, so every inpaint result is composited.
- `render` is not a registry capability. It is a `media_jobs` row with `capability: 'render'` and `provider_id: 'local-ffmpeg'` (built-in, not listed by `/providers`), on its own CPU queue (one at a time), separate from the GPU queue.
- Providers are edited only in the config file (no write route or screen in this build). The `admin` scope note above does not apply yet.
- Routes (`server/media/providers/routes.js`):
  - `GET /api/media/providers?capability=` → `[{ id, type, capabilities, ready, why }]` (no URLs, no key names).
  - `POST /api/media/jobs` `{ capability, providerId?, input }` → `{ id }` (`run` scope).
  - `GET /api/media/jobs/:id`, `GET /api/media/jobs?ids=a,b,c`, `POST /api/media/jobs/:id/cancel`.
- Progress: the client polls every 2 s while a job is active (the pattern Creation Studio already uses). Each change is also published on the bus as `system.media` for later use.

### 3. Inpaint canvas

Server (`server/media/inpaint.js`):
- Takes the base image name (must resolve inside `data/media` or `data/video`, contained path), a mask PNG from the browser (same size as the image after the client scales it, white = repaint), a prompt, and an optional provider id.
- The identity guarantee covers the **painted** mask. Feathering (default 4 px) runs **inward only**: the blend weight ramps from 0 at the painted edge to 1 a few pixels inside it, so nothing outside the painted area changes. (This deliberately differs from the outward blend in `looks/index.js:491-493`.) The provider is sent the painted mask grown by a few pixels so it has context, but its pixels only land inside the painted area.
- After the provider: resizes the provider output to the base size if needed, then **composites**: `result = base * (1 − m) + gen * m` with sharp, where `m` is the mask. Outside the hard mask (`m = 0`) the bytes of the decoded base are copied unchanged. A test asserts every pixel outside the mask equals the base.
- Saves the result as a new file and records provenance with `noteMedia(name, 'inpaint', { parent, mask, prompt, provider, jobId })` (`server/media/media-meta.js:63`). The mask PNG is also kept (`<name>.mask.png`) so a pass can be reproduced.
- Route: `POST /api/media/inpaint` (multipart: `mask` file plus fields) → `{ jobId }`. `GET /api/media/versions/:file` → the chain of parents and children for undo.

Client (`client/src/panels/media/InpaintCanvas.jsx`, plus pure helpers in `inpaintCanvas.js`, unit-tested):
- Opens as a full-width overlay from an "Edit region" button on each image in `MediaPanel` `RecentFiles`/`MediaView` and on Creation Studio image outputs.
- Two stacked `<canvas>`: the image, and a mask layer drawn with a round brush (size slider), an eraser, and "clear". The mask shows as a translucent red overlay.
- Prompt box, optional negative prompt, provider dropdown (from `GET /api/media/providers?capability=inpaint`, showing only ready ones first), a strength slider, and "Run".
- Undo/redo: local stroke history for the mask (Ctrl+Z/Ctrl+Shift+Z) while painting, and a version strip of passes (from `/api/media/versions`). "Undo pass" makes the parent the current image. Nothing is deleted.
- Before/after: a draggable split slider over the current pass and its parent, plus a "hold to see before" key (space).
- Status line with the job's stage and progress bar while it runs.

### 4. Clip timeline

Data (`server/media/timeline.js`):

```
timelines(id PK, title, width, height, fps, music_job_id?, created_at, updated_at)
timeline_clips(id PK, timeline_id, position INTEGER, source  -- 'file' | 'job'
               file TEXT?, job_id TEXT?, spec_json TEXT?,       -- spec for a clip still to generate
               trim_in REAL, trim_out REAL?, duration REAL?, fit TEXT -- 'trim' | 'pad' | 'speed'
               note TEXT, created_at)
```

- A clip is either an existing video file (from `data/video`) or a generation spec (capability `t2v`/`i2v`, prompt, seconds, provider, optional start image). "Generate" creates a `media_jobs` row linked by `timeline_clip_id`. When it finishes, the clip's `file` is filled.
- Effective clip length = `duration` if set, otherwise `trim_out − trim_in`. `fit` decides how a mismatch is resolved: `trim` (cut), `pad` (hold the last frame, via `conform.js`), `speed` (setpts).
- Render (`POST /api/timelines/:id/render`): refuses if any clip has no file yet (lists which). Otherwise ffmpeg normalizes each clip to the timeline's size/fps/pixel format (letterboxed), applies trim/fit, concatenates (concat filter, re-encode to H.264 + AAC, silent audio added where missing), optionally mixes the music bed, verifies length with ffprobe, and writes to `data/video`. It runs as a `media_jobs` row with capability `render` and local, CPU-only ffmpeg, so it needs no GPU lease. Reuses `videoInputPath` containment (`video-engine.js:72`) and ffmpeg spawn helpers.
- Routes: CRUD for timelines and clips, `POST /api/timelines/:id/clips/reorder` `{ order: [clipIds] }`, `POST /api/timeline-clips/:id/generate`, `POST /api/timelines/:id/render`.

Client (`client/src/panels/media/TimelineTab.jsx`, plus pure helpers `timeline.js`, unit-tested), as a new `MediaPanel` tab "Timeline":

```
[Project: Agent intro ▾] [+ New]                     1280×720 · 24 fps · total 0:23   [Render]
┌──────────┬──────────┬────────────┬──────────┐
│ clip 1   │ clip 2   │ clip 3     │ + Add    │   ← drag to reorder, width ∝ length
│ 0:04 ✓   │ 0:06 ▓▓░ │ 0:05 queued│          │
└──────────┴──────────┴────────────┴──────────┘
Selected: clip 2 — "Chandra waves at the camera"  provider [hf-wan ▾]  i2v from [image ▾]
trim in [0.0] out [6.0]  duration [6.0]  fit [trim ▾]   preview ▶   [Generate] [Replace file]
```

- Drag-and-drop with native HTML5 DnD (no new library). The order is saved on drop.
- Each clip card shows a thumbnail (first frame, server-made via ffmpeg) and its status and progress from `GET /api/media/jobs?ids=…`.
- The selected clip's preview `<video>` plays from the trim in to the trim out.
- A rendered output appears under the timeline with a link to `/video/<file>` via the existing shelf route.

### 5. Wiring and tools

- The routes mount in `server/app.js` next to the other media routes. The registry starts lazily (first use), so it adds no boot work.
- Fleet tools so agents can use the same thing: `media.providers`, `media.inpaint`, `media.timeline.render`. Following the shared-tools rule, every agent can reach them; approvals stay the safety.
- `.env.example` gains commented `HF_TOKEN=`, `GEMINI_API_KEY=` and `CHANDRA_MEDIA_PROVIDERS=config/media-providers.json`.

### 6. Testing (test-first)

- Registry: config loading, defaults from env, `pick` honours readiness and preference, secrets never appear in `list()` output or stored errors.
- Each adapter against a fake: a local HTTP fake ComfyUI, a fake worker (as the `workers*.test.js` tests do), a fake MCP stdio server returning an image content item, a fake HTTP API for the recipe engine (direct and poll), a fake HF/Gradio endpoint.
- Inpaint composite: random image, random mask, a "generator" that returns noise everywhere. Assert pixels outside the mask are identical to the base, and pixels inside differ.
- Timeline: reorder, effective length rules, render on two small synthetic ffmpeg clips of different sizes/fps (skipped when ffmpeg is missing), with ffprobe checks of duration and size.
- Client helpers: mask scaling, brush stroke history and undo, timeline length math and reorder.
- One real check, by hand, recorded in the demo notes: a local ComfyUI inpaint on this PC. Vaughn chose (2026-12-11) option (a): run it once at a quiet moment from a second server in the worktree (other port, own data dir), only after confirming the live server holds no GPU lease (`GET /api/media/gpu`) and Ollama has nothing loaded (`/api/ps`); skip if either is busy. No change to the live server's lease code in this build; a cross-process lease is a possible later change.
- Video generation (t2v/i2v) is tested against stand-in servers only. `.env` has no `HF_TOKEN` or `GEMINI_API_KEY` today, so a real video run waits until Vaughn adds a key and a spending limit; the example config shows how.

## Calls left to the builder

- Exact SDXL inpaint graph nodes and defaults (steps, cfg) for the local adapter, matching the worker's.
- Brush cursor look and colours, within the existing Media panel styles.
- Whether thumbnails are cached on disk or generated per request (cache them under `data/video/.thumbs` if simple).
- The parallel cap for remote jobs (2 by default).

## Built (2026-12-12)

Implemented on `feat/media-canvas-timeline` following `docs/superpowers/plans/2026-12-11-media-canvas-timeline.md`. The demo path and what was and was not verified are in `F:\Claude-Work\chandra-media-canvas-timeline\DEMO.md` (outside the repo). The real local inpaint check passed: SDXL on the RTX 3070 under the GPU lease, with every pixel outside the mask byte-identical. Not merged.
