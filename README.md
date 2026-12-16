<!-- status-badge:start -->
[![Status: Active](https://img.shields.io/badge/status-Active-brightgreen)](#current-status-dec-14-2026) [![security.yml](https://github.com/eyeoverthink/chandra-fraymus/actions/workflows/security.yml/badge.svg?branch=main)](https://github.com/eyeoverthink/chandra-fraymus/actions/workflows/security.yml)
<!-- status-badge:end -->

<p align="center">
  <img src="docs/brand/fraymus-orb-256.png" alt="F.R.A.Y.M.U.S. — the live orb: four processes around the neural core" width="160" />
</p>

<h1 align="center">CHANDRA-FRAYMUS</h1>

<p align="center">
  <strong>A local, self-measuring AI workspace: agents, a film and world studio, and an intelligence loop that has to prove what it claims.</strong><br/>
  <em>by eyeoverthink®</em>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-%3E%3D22.13-brightgreen" alt="Node 22.13+" />
  <img src="https://img.shields.io/badge/models-local%20only-blueviolet" alt="Local models only" />
  <img src="https://img.shields.io/badge/shared%20agent%20tools-429-orange" alt="429 shared tools" />
  <img src="https://img.shields.io/badge/REST%20routes-1%2C197-blue" alt="1,197 routes" />
  <img src="https://img.shields.io/badge/SQLite%20tables-267-9cf" alt="267 tables" />
  <img src="https://img.shields.io/badge/test%20files-152-success" alt="152 test files" />
  <img src="https://img.shields.io/badge/license-private-lightgrey" alt="License" />
</p>

<p align="center">
  <a href="#what-chandra-is">What it is</a> ·
  <a href="#what-you-can-ask-it-to-do">What it does</a> ·
  <a href="#how-it-is-built">Architecture</a> ·
  <a href="#the-studio">Studio</a> ·
  <a href="#worlds-cities-and-camera-takes">Worlds</a> ·
  <a href="#the-intelligence-loop">Intelligence</a> ·
  <a href="#agents-and-tools">Agents</a> ·
  <a href="#measured-results">Measured results</a> ·
  <a href="#rules-chandra-keeps">Rules</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#documentation-map">Docs</a>
</p>

---

<!-- status-2026-12-14:start -->
## Current status (Dec 14, 2026)

- **What it is:** Chandra: a local, self-measuring AI workspace with agents, a film and world studio, and an intelligence loop that has to prove what it claims.
- **Live / maintained:** Actively maintained; runs on your own machines, no hosted site.
- **Just merged:** Closed the empty WIP draft #12. Nothing merged in this pass.
- **Open PRs pending:** #14 (export recorded city worlds to Mender): the 2 high CodeQL alerts and the master conflict are fixed and its checks pass; 2 medium "network data written to file" alerts remain, so it waits for review.
<!-- status-2026-12-14:end -->

## What Chandra is

Chandra is one Node.js server and one React interface that run on your own machines. You type (or say) what you
want on its home screen, and an agent with access to a few hundred shared tools does it: answers from an offline
encyclopedia and offline maps, paints and films, builds a walkable 3-D city of a real address, writes a song, trains a
character, reads a PDF you dropped in, or reports on itself. Behind the home screen a daemon keeps working when you
are not there: it sets itself goals from measured problems, runs them, scores the results, dreams over what happened,
and changes its own settings — and every one of those steps is held to a measurement, not to its own opinion of itself.

Three ideas run through all of it:

1. **Local first, free first.** Every model is open-weight and runs on machines you own (a pool of four: two GPUs and
   two CPU servers on a private network). Nothing in the app calls a paid model. The only outside calls are optional
   (public web search, Wikipedia when the offline copy is missing) and each one says so where it is used.
2. **Proof over claims.** A film is not on the shelf until it passes its checks; a program is not a skill until it ran
   and printed `ALL PASS`; a self-change is not kept unless the objective measured over the next hour says so; a dream is
   not stored unless it quotes what really happened. When a check fails, the result says why and the failure is kept.
3. **A person decides what leaves the machine.** Anything that spends money, posts, pushes, changes a live store or
   touches someone's likeness stops for approval. Agents get every shared tool; the safety is in the approvals, not in
   hiding tools from them.

This README describes the system as it is on **5 December 2026**. The full development history (phases E → AD and
everything since) is kept word for word in [`docs/README-ARCHIVE-2026-12-05.md`](docs/README-ARCHIVE-2026-12-05.md);
the engineering reference every agent working on the code reads first is [`CLAUDE.md`](CLAUDE.md).

---

## What you can ask it to do

Type these on the home screen (`/`), in **Agent** mode. Each row is a real path through the code, tested end to end.

| You type | What happens | Where it lives |
|---|---|---|
| "a 40 second 8-bit short about a lighthouse keeper and her dog" | A writer model drafts the script (checked for length, speakers, staging), backdrops are painted, characters are pixel-forged from their descriptions, lines are voiced, the studio renders, eleven film checks run. | `server/media/make.js`, `make-plan.js`, `sprite-forge.js` |
| "a Kurzgesagt-style explainer on why the sky is blue" | Facts come from the offline encyclopedia; a flat-vector film is assembled from a fixed visual vocabulary and drawn frame by frame; shape morphs between shots. | `server/media/flat/` |
| "a walkable 3D map of 100 Grand Ave, Oakland" | The address is placed offline; buildings, streets, signs, real hills, traffic lights, cars and people are built from the local map tiles; the page is opened and walked in a real browser before it is kept. | `server/media/city-data.js`, `page-kit/city.js` |
| *(attach a camera take recorded in a city)* "make it a rainy night film" | The take is replayed in its world as colour, clay and depth passes, the still ends are trimmed, and Wan 2.2 Fun Control repaints it following the camera path. | `server/media/take-film.js`, `looks/index.js` |
| "turn this picture into woodblock / 8-bit / ASCII / toy bricks" *(attached)* | One of 20+ deterministic looks; video keeps its sound. | `server/media/looks/` |
| "a 60 second warm indie folk song about …" | ACE-Step 1.5 writes it; the song is measured (length, tempo, every lyric heard back by Whisper) before it is kept. | `server/media/music.js` |
| "train Mara so she looks the same in every shot" | A turnaround sheet is painted, cut into views, each checked by a vision model against her description, then a small SDXL LoRA is trained and compared with and without it. | `looks/turnaround.js`, worker kind `lora` |
| "how much paracetamol can an adult take in a day?" | The agent searches the offline library (Wikipedia, MedlinePlus, NHS…) and cites the page, or says it found nothing. | `server/media/nomad-library-tools.js` |
| "how far is the system from AGI?" | A tool reads 12 falsifiable requirements from the tables that measure them and the agent answers from those numbers. | `server/intelligence/agi-progress.js` |
| *(attach a PDF, a scan, a voice note)* "summarise this" | Text, PDF and Office files are read; scanned pages are OCR'd; audio is transcribed by Whisper on a worker. | `server/fraymus-os/attachments.js` |
| *(paste 30,000 characters)* | A paste over 8,000 characters becomes an attached text file the agent reads in full. | `server/fraymus-os/command-service.js` |
| "a 20 second realistic film of a woman waiting for the last train in the rain" | The writer plans checked shots, a storyboard of realistic stills is painted first (stop there to look, or continue), each still is brought to life, joined with cross-fades, graded and given a rain bed. | `looks/shortfilm-plan.js`, `looks/index.js` |
| "show where it says the sky is blue because of Rayleigh scattering" | The source page (offline library or Wikipedia) opens with the supporting sentence highlighted and is filmed; a line the page does not support is refused. | `server/media/citation-shot.js` |
| "make me a tool that checks whether an ISBN-13 is valid" | The verifier writes a program that must prove itself by running its checks; the Skill Forge turns it into a sandboxed tool every agent can call. | `server/intelligence/skill-make.js` |
| "add rain sound to this clip" | A synthesised ambience bed (rain, storm, city, wind, sea, forest, night, room), an optional impact hit, and the bed lowered under any voice. | `server/media/sound-pass.js` |

---

## How it is built

```mermaid
flowchart LR
  subgraph PC["This PC (hub)"]
    UI["React interface<br/>home screen · Nexus · drawers"]
    API["Express server :8787<br/>1,197 routes · WebSocket"]
    DB[("SQLite (WAL)<br/>267 tables")]
    D["Daemon<br/>goals · dreams · audit · kernel"]
    CT["CTRNN core<br/>256 neurons"]
    UI <--> API
    API <--> DB
    D <--> DB
    D <--> CT
  end
  subgraph Pool["Model pool (private network)"]
    H["fraymus-home<br/>RTX 5070 · qwen3:14b"]
    L["this PC<br/>RTX 3070"]
    K1["CPU server 1"]
    K2["CPU server 2"]
  end
  subgraph Worker["Worker on fraymus-home"]
    W["chandra-worker 1.10<br/>stills · Wan i2v/control · mesh · music<br/>inpaint · matte · depth · transcribe · lora"]
    N["Project NOMAD<br/>offline Wikipedia · maps · Kolibri"]
  end
  API -- "every model call" --> Pool
  API -- "SSH tunnel, signed receipts" --> W
  API -- "library, maps" --> N
```

| Part | What it is |
|---|---|
| **Server** | Node.js ESM, Express 4, better-sqlite3 in WAL mode, a WebSocket bus. Bound to loopback only; the interface is served from it. |
| **Database** | One SQLite file, `data/chandra.db`. Request logs and other high-rate writes are batched into transactions (one row per request at full durability cost ~50 ms on this PC). |
| **Model pool** | `server/intelligence/model-pool.js`. Every model call goes to the machine expected to finish first, measured per machine and model; a machine that fails is rested and the call moves on; a call no machine can finish in time is refused before it is sent. |
| **Scheduler** | `ollama-scheduler.js`: a priority queue in front of each card (interactive → agent runs → scoring → goals → … → dreams); low-priority work is dropped rather than piled up. |
| **Worker** | `scripts/worker/chandra_worker.py` on the machine with the big card (a running job can be cancelled from the hub). The hub calls it through an SSH tunnel; every job returns a receipt binding the request, its content digest and the SHA-256 of every output. It holds one shared GPU lock with the other programs on that machine. |
| **Interface** | Vite + React: the F.R.A.Y.M.U.S. home screen (live orb of real processes, command bar with attachments, artifact library), the Nexus views (Command Center, Constellation, Canvas, Library) and 60 detail drawers. |
| **Tests** | `npm test` runs 152 test files on throwaway databases; a test can never touch `data/`. Real browsers, real ffmpeg and stand-in model servers are used where it matters. |

---

## The studio

Everything made lands in one **library** (home screen → *Made here* → *Library*): films, pictures, songs, 3-D models,
sites, worlds, games, camera takes, documents, drafts, reports and skills. Each item downloads in its own format, as a
**bundle** (the file + how it was made + the folder it was made in), or a whole kind exports as one ZIP with an index.

### Films from a sentence — `Make`
- **Looks:** 8-bit, 2-bit, cartoon, comic (pages + PDF + motion), explainer, flat vector (Kurzgesagt-style), stick figures.
- **Writers** on the model pool; the script is checked mechanically (length against the voice's measured pace, one
  speaker per line, no character talking to itself, staging rules) and sent back with the reason when it fails.
- **Voices** from VoiceStudio (cloned voices, local); a film that started in a voice never finishes in another.
- **Facts** for explainers from the offline encyclopedia; the lineage names the source. Explainers are drafts until a
  person reads them — a 14B writer still makes factual errors, and the README will not pretend otherwise.
- **Episodes:** a premise becomes 3–8 acts, each a normal film that must say what its beat says and repeat no line;
  acts are joined with title cards.

### Pictures and clips — `Looks`
| Tool | What it does |
|---|---|
| `looks.convert` | Any picture or clip into a look (comic hybrid, woodblock, brunaille, paper cutout, charcoal watercolour, rotoscope, painted, gold ornament, low-poly ink, anime cel, ASCII, toy bricks, 8-bit, 16-bit, 2-bit, silkscreen, stencil, newsprint). |
| `looks.generate` | New pictures from a recipe (pastoral anime, shonen action, photoreal, pop silkscreen…). Artist and franchise names only route; they never reach the prompt, and franchise characters become original ones. |
| `looks.animate` / `looks.rig` | Camera moves over a still; rigs split subject and background so the move shows real parallax (measured). |
| `looks.motion` / `looks.extend` | Wan 2.2 brings a still to life / continues a clip from its last frame; the seam is measured. |
| `looks.layers` | Subject (U²-Net) + repainted background plate + a tile level read from the plate. |
| `looks.vector` | Pictures and clips traced into real SVG (ink, cutout, comic, neon). |
| `looks.avatar` | A 3-D model (Hunyuan3D) from a picture or words, filmed turning in any look. |
| `looks.from_take` / `world.film_take` | A camera take in a 3-D world, repainted as a film that follows the camera. |
| `looks.cast_views` / `looks.cast_train` | Reference views of a cast member (single portraits, the best one turned around by Wan, every frame checked), and a character LoRA trained from them. |
| `looks.short_film` | A realistic short film: planned shots → storyboard stills → each brought to life → joined, graded, given sound. |
| `looks.sound` | A sound pass on any clip: ambience bed chosen from the words, optional hit, ducking under voice. |
| `looks.citation` | The source page with the supporting sentence highlighted, filmed; refused when the page does not support the line. |

### A show's look — the series bible
A **series** is measured from reference pictures (palette, key, contrast, saturation, warmth in Lab) and described by
a local vision model (lighting, colour, lens, rendering, texture, atmosphere, composition, what to avoid). Its STYLE,
FINISH and EXCLUSIONS are pasted into every prompt of every maker; every result gets a **style match** score; films are
**colour-graded** to the series with a 33³ LUT (also written as a `.cube` for Resolve/Premiere).

A series has a **cast**: characters, products and locations described through a questionnaire (age, build, hair,
marks, outfit, voice, manner…). A real person can only be a cast member with their recorded consent. A cast member's
reference set is painted as one-picture turnaround sheets — four photographs of the same person side by side — cut
into panels, and **every panel is read by a vision model and judged in code** (one person, the described garments in
the described colours, the described hair, a photograph and not a render, no props that were not given). Only views
that pass are kept, and only those train the character's LoRA.

### Music
ACE-Step 1.5 on the worker. A song plan (tags, BPM, key, lyrics sized to the length) is checked, the result is
measured (music length without trailing silence, tempo by autocorrelation, every lyric line heard back by Whisper), and
retried once when it falls short.

### Pages, games and chains
- **Pages:** one self-contained HTML file per request, opened in a real browser under the same content policy a visitor
  gets; it must draw, and move when motion was asked. Components such as a real-coastline spinning globe are inlined.
- **Platform games** from words or a picture; a level ships only if a search over the real jump physics can finish it.
- **Make chains:** several makers in a row (story → short, topic → explainer pack, picture → motion, story → game),
  each step handed the last step's summary and file; a step that ignores what it was handed fails the run.

---

## Worlds, cities and camera takes

- **Walkable worlds** of real places stand on real ground: elevation tiles, coastlines as the water line, landmarks at
  their encyclopedia coordinates; a world from a picture uses measured depth (Depth Anything V2).
- **Street-level cities** for any built-up place or address: buildings from the map (heights where mapped), streets cut
  into the terrain, real hills, signs for named shops, lighting with baked ambient occlusion and sun shadows, live
  weather from the US weather service, and **traffic**: cars and people on the real street graph, traffic lights at
  junctions found by geometry.
- **Traffic lab:** an Intelligent-Driver-Model simulator that first had to reproduce Webster's signal formulas within
  25 % before it was allowed to predict anything. Chandra retimes a city's lights in it, keeps the plan only if it wins
  on seeds it never saw (Union Square: 32.3 → 17.6 s mean delay, p = 0.016), and the city page then runs on that plan.
  What-ifs (rush hour, rain, a closed street) are forecasts, never applied.
- **The machine city:** Chandra itself as a city — districts for agents, memory, models, studio, intelligence and
  receipts; every saved thing is a building you can enter; couriers carry real events between them; the sky is the
  system's health.
- **Camera takes:** in any city press **R** to record, **P** to reset, **O** to replay, then *Save take*. A take renders
  as colour, clay and depth passes, and becomes a film with `world.film_take` — attach the `.json` on the home screen
  and say what the film should look like.

---

## The intelligence loop

The daemon runs a cycle every ~18–45 minutes (paced by measured load). The parts, each with its own measurement:

| Part | What it does | What keeps it honest |
|---|---|---|
| **Goal engine** | Proposes goals that cite a measured problem (`P1…`: a blocking audit finding, an error class, a weak capability family) or one of the person's projects, each with a "done when". | Goals naming memory categories as subjects, or repeating a job in new words, are refused. |
| **Goal executor** | Picks the next goal and the agent most likely to do it well, runs it, records the outcome. | Agent choice is keyword fit × measured quality; poor forged agents are retired (reversibly). |
| **Outcome scorer** | Scores every outcome 50 % judged / 50 % measured; a person's 👍/👎 outweighs both. | An outside referee showed the local judge is generous; the README's quality numbers say so. |
| **Self-audit** | Every 15 minutes: repeated actions, flat metrics, producers without consumers, rows stuck "running". | One blocking alert at most; findings resolve themselves when the condition clears. |
| **Self-modification kernel** | Moves live knobs (one at a time, an hour each) and builds tested code changes on branches. | A change that slows the system is kept only on a measured gain; **the kernel never merges code** — a person does. |
| **Verifier** | Writes self-proving programs; the sandbox runs them first; the critic may only object with a concrete failing input. | Approval = exit 0 ∧ `ALL PASS` ∧ no `FAIL`. |
| **Skill Forge** | Turns verified programs into sandboxed tools every agent can call. | Each call is measured; a skill that fails more than half its calls is retired. |
| **Reasoner + capability gauge** | Strategies (direct, chain of thought, voting, program, induction, search over a domain model) chosen by a bandit; an eight-family benchmark with computed answers. | g-score on held-out items, paired against the raw model; lessons are kept only when a sign test says they help. |
| **Memory** | Hybrid search (FTS5 + local embeddings, fused), facts with supersession, grounded dreams that must quote what happened. | A frozen gold set re-scored on every change; dreams that do not quote evidence are dropped. |
| **Research scout** | Reads arXiv and Hacker News for papers that name something the system can move. | The scout never acts; the kernel tests what it proposes like any other proposal. |
| **CTRNN + consciousness gate** | A 256-neuron recurrent network fed by the system's senses; four integrated-information style measurements gate how bold the autonomy is. | Read as measurements of a network, not a claim about minds; a reading that never changes is capped. |
| **Narrator** | Speaks what happened in a cloned voice, one factual sentence per event. | Lines that invent a number or a name are spoken in their plain template instead. |

---

## Agents and tools

- **Every agent reaches every shared tool** (429 at last count). A manifest's tool list is a preference, pinned into its
  offer, not a fence. Each run is offered the 24 most relevant schemas; `tools.search` and `tools.load` reach the rest.
- **Approvals** stop any tool that changes something outside Chandra: a store, a post, money, a push, a message, a file
  outside the workspace, someone's likeness. An agent's browser only reaches public web addresses.
- **Tool calls are receipted**: each finished run and each approval decision is signed (Ed25519, RFC 6962 Merkle) with
  hashes of arguments and results, verifiable offline with `npx @eyeoverthink/ai-receipt verify`.
- **Narration guard:** a reply that claims a tool ran when it did not is caught, nudged once, and never stored as a memory.
- **Tools that own their reply** (film, music, world, look jobs) end the run with their own words, so a small model
  cannot invent a result.

---

## Knowledge, offline

- **Project NOMAD** on the worker machine: an offline library (full English Wikipedia, MedlinePlus, NHS, repair and
  survival guides, programming docs) searched in under a second; offline map tiles (Protomaps) for the western US and
  the UK; Kolibri lessons that can be filmed as explainers.
- **Chandra Library:** Chandra's own checked output (films, worlds, games, skills, reports) is built into a book and
  placed in NOMAD's library every six hours when it changed.
- **Offline maps** answer "where is…" and "what is around…" with distances and directions, including street addresses,
  with nothing sent to an online geocoder.

---

## Measured results

Numbers from the system's own measurements, with how far to trust each.

| What | Result | Trust |
|---|---|---|
| Reasoner vs raw model, 48 paired items | g 0.583 → 0.812; planning 0/6 → 6/6 with search | p = 0.004 on one seed set; planning gain replicated on fresh seeds |
| Memory search vs "ten newest" | nDCG@5 0.36 → 0.93 (local judge); 0.04 → 0.89 (outside referee) | the step is real; keyword vs hybrid cannot be separated |
| Memory about the task in prompts | goal quality 0.312 → 0.377 over 32 paired tasks | p = 0.056: likely, not proven |
| Traffic retiming, Union Square | 32.3 → 17.6 s mean delay on unseen seeds | the demand is invented, not counted |
| Films | every film on the shelf passed its checks (length, sync, captions, no blank shots…) | checks prove form, not that the film is good or the facts true |
| Cast views (Mara, 2026-12-05) | the first orbit method gave six identical frames and the wrong coat; one-picture sheets + vision checks gave 10 of 16 views facing four ways | hair and render faults found by eye on the second run led to new checks |
| Context window fix | agent right answers 12/20 → 17/20 when prompts stopped being cut at 4,096 tokens | 20 questions, one run each |

---

## Rules Chandra keeps

- **No paid models, ever.** Not for agents, not for scheduled jobs.
- **Approval before anything outward:** posting, publishing, spending, pushing, changing a live store, messaging.
- **Consent for real people:** a real person's face or voice is only used with their recorded consent.
- **No impersonation:** franchise characters are rewritten as originals; real brands stay out of generated ads; AI-made
  output is labelled as such.
- **Nothing private leaves:** prompts go only to machines on the private network; secrets live in `.env` and token
  files that are never committed.
- **The kernel never merges its own code.**
- **Tests never touch real data:** every test runs on a throwaway database.

---

## Phone (LocalMind)

An iPhone running LocalMind can save pages and ask Chandra things over the tailnet. It is off by default.

1. **Turn on:** set `PHONE_BRIDGE=1` in `.env` (optional `PHONE_BRIDGE_PORT`, default 8798, and `PHONE_BRIDGE_BIND`),
   then restart Chandra by the project's restart rule. The bind is IP-only: a tailnet address (100.64.0.0/10), RFC 1918,
   loopback or fc00::/7, and the address must exist on this machine. Anything else leaves the bridge off, with the reason
   in the log. It serves `POST /mcp` only, at `http://<tailnet-ip>:8798/mcp`.
2. **Make a token:** `node scripts/phone-token.mjs --name <device> [--days N]`. It prints LocalMind's "Import JSON" once
   and never stores the token.
3. **Import it:** in LocalMind open MCP Tools and paste the JSON.
4. **What the phone can do:** the token reaches exactly five tools: `phone.save` (a page, text or note, safe to resend
   with the same id; with no id, Chandra derives one from the content, so a resend of the same content is still one
   save; `kind` is inferred when left out), `phone.saves` (your recent saves), `phone.ask` (ask an agent; it waits up to 60 s, then returns
   `{ runId, status: "running" }` and the run keeps going), `phone.approvals` (what is waiting for you) and
   `phone.results`. `phone.results` with a `runId` from `phone.ask` returns `{ runId, status, reply }` for that run (only
   runs this phone started); without one it lists recent finished work plus this phone's recent asks and their status.
   A phone ask is charged to the person, not the agent, and is never queued behind background work. The token cannot
   reach the rest of the API or MCP server, and it is refused by every other route.
5. **Saved text is untrusted:** agents read saved page text only through `phone.saves_search`, which marks the run
   untrusted.
6. **iOS and Android:** LocalMind on iOS can reach the bridge (it allows plain HTTP loads). Its Local API, where the
   phone serves its own model, is Android-only, so an iPhone cannot be a model host.
7. **Revoke:** `node scripts/phone-token.mjs --list`, then `--revoke <id>`. It takes effect on the next request.

`node scripts/phone-dryrun.mjs` replays LocalMind's call order against the real handler on loopback, without a server.

---

## Quick start

Requirements: Node.js ≥ 22.13, [Ollama](https://ollama.com) with at least one chat model, ffmpeg on PATH. Optional:
a second machine with a GPU for the worker, VoiceStudio for cloned voices, Project NOMAD for the offline library.

```bash
npm install
cp .env.example .env        # then edit: OLLAMA_BASE_URL, MODEL_HOSTS, CHANDRA_WORKERS …
npm run dev                 # server :8787 + client :5173
```

| Command | What it does |
|---|---|
| `npm run dev` | Server and Vite client together |
| `npm run server` / `npm run client` | One of them |
| `npm run build` + `npm start` | Production build, served by the server |
| `npm test` | All 152 test files on throwaway databases; fails if any test file does not exit on its own |
| `npm run skills:sync` / `skills:check` | Regenerate (or check) the live inventory below and the `/chandra-*` agent skills |

Key environment variables (full list in [`CLAUDE.md`](CLAUDE.md)):

| Variable | Meaning |
|---|---|
| `OLLAMA_BASE_URL` | This PC's Ollama (default `http://127.0.0.1:11434`) |
| `MODEL_HOSTS` | The model pool: `name=model@url\|slots=N\|slow=K\|ctx=…`, best first. Add `\|api=openai\|keyenv=VAR` for a machine that speaks OpenAI Chat Completions (LocalMind on a phone, llama.cpp server, vLLM); its key is read from `VAR` |
| `CHANDRA_WORKERS` | Workers, e.g. `home=ssh://user@host:47210` (an SSH tunnel; the worker listens on its own loopback) |
| `FRAYMUS_VOICESTUDIO_URL` | Local VoiceStudio for cloned voices |
| `NOMAD_KIWIX_URL`, `NOMAD_MAPS_URL` | Project NOMAD's library and maps |
| `WEATHER_LOCATION` | A place name or `lat,lon` for the weather sense (resolved offline; only rounded coordinates are sent) |

### The worker
On the machine with the big card: `python scripts/worker/chandra_worker.py --check` prints what that machine can do
(stills, Wan image-to-video and control, Hunyuan3D, ACE-Step, inpaint, matte, depth, transcription, LoRA training) and
what is missing. See [`scripts/worker/README.md`](scripts/worker/README.md).

---

## Repository map

```
server/
  app.js, runtime.js        Express app, route installation order (param routes last), fleet tool registration
  fleet/                    agent runtime, manifests, tool selection, approvals, receipts, bus, forge
  fraymus-os/               home screen: command service, attachments, pulse, brain graph, system report
  intelligence/             daemon parts: goals, executor, scorer, self-audit, kernel, verifier, skill forge,
                            reasoner, capability gauge, memory search, facts, dreams, CTRNN, model pool, scheduler
  media/                    studio: make, flat/, looks/, series, music, episodes, chains, worlds, cities, takes,
                            traffic lab, games, pages, workers, offline wiki, NOMAD, maps, library export
  hermes/                   free web tools (RSS, scrape, OSINT, package audit, site publishing, artifact shelf)
  fraymus/                  identity, encodings, mesh protocol, ledger, dreamer and the original intelligence stack
client/src/                 React: fraymus/ home screen, nexus/ views, panels/ drawers
scripts/                    worker, skills-sync, test runner, library builder, Colab notebooks
agents/                     hand-written agent manifests (forged ones live in data/agents/)
docs/                       outlines, methods and history (map below)
test/                       152 test files
```

---

## Documentation map

| Document | What it covers |
|---|---|
| [`CLAUDE.md`](CLAUDE.md) | The engineering reference: every subsystem, its tables, routes, gotchas and measured results |
| [`docs/WORLD-TO-FILM-OUTLINE.md`](docs/WORLD-TO-FILM-OUTLINE.md) | Worlds → camera takes → films; the series bible, cast, avatars; methods absorbed from creators' videos |
| [`docs/AGI-BLUEPRINT.md`](docs/AGI-BLUEPRINT.md) | Twelve falsifiable requirements and what exists for each |
| [`docs/FLAT-ANIMATION-METHOD.md`](docs/FLAT-ANIMATION-METHOD.md) | How the flat vector films are assembled |
| [`docs/NEXUS-ENGINE-CREATION-METHODS.md`](docs/NEXUS-ENGINE-CREATION-METHODS.md) | Creation methods mapped from the Nexus Engine app, and what was built from them |
| [`docs/SOVEREIGN-STUDIO-OUTLINE.md`](docs/SOVEREIGN-STUDIO-OUTLINE.md) | The local studio plan and its review |
| [`docs/WEIGHTS-AND-GEMINI-OUTLINE.md`](docs/WEIGHTS-AND-GEMINI-OUTLINE.md) | Teaching the weights; the outside referee |
| [`docs/HOME-AND-HERMES-OUTLINE.md`](docs/HOME-AND-HERMES-OUTLINE.md) | The home screen and the Hermes tool fleet |
| [`docs/README-ARCHIVE-2026-12-05.md`](docs/README-ARCHIVE-2026-12-05.md) | The previous README, kept whole: every phase as it was written |

---

## Phase history

The system was built in lettered phases; each is described in full in [`CLAUDE.md`](CLAUDE.md) and the archive.
(These headers are read by `npm run skills:sync`.)

### Phase E: Deployment & Distribution
### Phase F: Structured Observability
### Phase G: Resilience & Recovery
### Phase H: Performance & Profiling
### Phase I: Caching & Optimization
### Phase J: Database Optimization
### Phase K: Process Supervisor & Auto-Healing
### Phase L: API Gateway & Rate Limiting
### Phase M: Configuration Management & Feature Flags
### Phase N: Autonomy Loop Hardening (2026-11-08)
### Phase O: CTRNN Homeostasis, Persistence & Gate Liveness (2026-11-08)
### Phase P: Goal Executor — cognition reaches action (2026-11-08)
### Phase R: Credit Assignment (2026-11-08)
### Phase Q: Outward Senses (2026-11-08)
### Phase S: Self-Audit Organ (2026-11-08)
### Phase T: Skills Stay Live (2026-11-08)
### Phase U: Hive — mesh, bridge and FMP/1 (2026-11-08)
### Phase V: Stop the thrash — Ollama scheduler (2026-11-09)
### Phase W: Credit assignment you can see (2026-11-09)
### Phase X: World contact — pollers (2026-11-09)
### Phase Y: Self-Modification Kernel (2026-11-09)
### Phase Z: Grounded proposals and function-level patching (2026-11-09)
### Phase AA: Research Scout (2026-11-09)
### Phase AB: Verifier revival — evidence first (2026-11-09)
### Phase AC: Skill Forge (2026-11-10)
### Phase AD: General Intelligence Core (2026-11-10)

Since phase AD the work has been organised by area rather than letter: the studio (Make, flat films, Looks, music,
episodes, chains, games), the model pool and worker, offline knowledge (NOMAD, maps, Kolibri), walkable worlds and
street-level cities, the traffic lab, the machine city, camera takes and films from takes, the series bible, cast and
character training, tool receipts, and the home screen.

---

## Credits

**Built by [eyeoverthink®](https://github.com/eyeoverthink).** Open models and tools it stands on include Ollama,
Qwen, SDXL, Wan 2.2, Hunyuan3D, ACE-Step, Depth Anything V2, U²-Net, faster-whisper, ComfyUI, kohya sd-scripts,
Kiwix/Project NOMAD, Protomaps and OpenStreetMap (© OpenStreetMap contributors), Natural Earth and the US National
Weather Service. Each model's licence is recorded beside its files on the machine that holds it.

**Core technologies:** Node.js, Express, SQLite (better-sqlite3), React, Vite, ReactFlow, WebSocket, WebGL, ffmpeg,
Ed25519, SHA-256.

## License

**Private — all rights reserved.** Copyright © 2024–2026 eyeoverthink®. This software is proprietary and confidential.
Unauthorized copying, distribution or use is prohibited. Third-party models and data keep their own licences.

---

## Live Inventory

Generated by `npm run skills:sync` from the filesystem, `data/chandra.db` and `GET /api/health`; `npm run skills:check` fails when it is stale. The same generator keeps the `/chandra-*` skills in `.claude/commands/` current.

<!-- skills-sync:begin inventory -->
_Regenerated by `npm run skills:sync` on 2026-12-11 from commit `419dc02`. Do not hand-edit this block._

| Thing | Count | Source |
|---|---|---|
| Features registered | **97** | runtime.js static list (server offline) |
| REST routes | **1447** | regex over 702 server files (`app.get/post/put/patch/delete`) |
| SQLite tables | **318** | `sqlite_master` in `data/chandra.db` |
| Server code | **702 files / 163,140 lines** | `server/**/*.js` |
| Intelligence modules | **100** | `server/intelligence/*.js` (routes files excluded) |
| FRAYMUS intelligence modules | **19** | `server/fraymus/intelligence/*.js` |
| Fleet tool definitions | **260** unique names | `name: '…'` across 7 tools files |
| Hermes executor functions | **51** (Hermes exposes 30 skills; extras are aliases/sub-skills) | `buildHermesExecutors()` in `fraymus-tools.js` |
| Workflow node types | **88** (88 handled in engine) | `NODE_CATEGORIES` in WorkflowCanvas.jsx vs `workflow/engine.js` |
| Detail Drawer panels | **66** entries / 69 panel files | `DetailDrawer.jsx` PANELS map, `client/src/panels/` |
| Nexus views | **6** (AgencyFrame, CommandCenter, ConstellationView, LibraryView, ManifestationPlane, YinStudioDock) | `client/src/nexus/*.jsx` |
| Agent manifests | **22** default + **88** forged on disk | `agents/*.md`, `data/agents/*.md` |
| Self-model subsystems | **30** (intelligence 18, fleet 3, workflow 1, commerce 1, media 1, core 3, ui 3) | `self-model.js` SYSTEM_MAP |
| README phases | **26** (AA AB AC AD E F G H I J K L M N O P Q R S T U V W X Y Z) | `### Phase X` headers in README.md |
<!-- skills-sync:end inventory -->

### Route catalog (generated)

<!-- skills-sync:begin routes -->
_Regenerated by `npm run skills:sync` on 2026-12-11 from commit `419dc02`. Do not hand-edit this block._

1447 unique routes. Top prefixes:

| Prefix | Routes |
|---|---|
| `/api/intelligence` | 239 |
| `/api/fraymus` | 87 |
| `/api/integrity` | 45 |
| `/api/fleet` | 41 |
| `/api/looks` | 30 |
| `/api/sites` | 29 |
| `/api/fraymus-os` | 28 |
| `/api/yang` | 27 |
| `/api/cast` | 25 |
| `/api/media` | 24 |
| `/api/awareness` | 23 |
| `/api/commerce` | 22 |
| `/api/db-optimize` | 22 |
| `/api/config-mgr` | 19 |
| `/api/goal-executor` | 19 |
| `/api/perspective` | 17 |
| `/api/studio` | 17 |
| `/api/agent` | 16 |
| `/api/supervisor` | 16 |
| `/api/profiling` | 15 |
| `/api/gateway` | 14 |
| `/api/distribution` | 14 |
| `/api/streaming` | 14 |
| `/api/chain` | 13 |
| `/api/security` | 13 |
| `/api/youtube` | 13 |
| `/api/agency-frame` | 12 |
| `/api/bands` | 12 |
| `/api/browser` | 12 |
| `/api/workflows` | 12 |
<!-- skills-sync:end routes -->
