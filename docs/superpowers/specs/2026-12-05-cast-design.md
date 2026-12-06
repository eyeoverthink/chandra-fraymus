# The Cast — Chandra's agents become people (design)

Date: 2026-12-05. Status: for Vaughn's approval. Author: Claude, from a conversation with Vaughn.

## Intent and why

Chandra has 84 fleet agents. Vaughn's idea: **the agents become the cast**. Each one names itself and designs its own
personality, face, voice and body — one by one — so the agents that already do the work become whole people who are used
across the app and in future work: in films and walkable cities, speaking in their own voice, doing their real job as an
agent, studying their field and getting better, and helping each other.

Why: so they "aren't just things that have no reason to evolve". An agent already accumulates memories and outcomes;
a person gives that history a face, a voice and a body. Every part is made once, serialized and reused — an
entity-component record — which should make rendering, physics, AI simulation, media design and interpretation simpler
later. (On another system, Vaughn was surprised by what happened when agents designed themselves; grounding each person
in their own history is the intended version of that.)

## Decided by Vaughn (2026-12-05)

- A **cast** of individuals, not a generated crowd.
- The cast is **the existing agents**; each names itself and designs its own personality and look, one by one.
- **Near-duplicate agents are merged** into one person; **retired agents are left out** (until restored).
- People **study on their own** within a daily allowance; **anything that publishes asks Vaughn first**.
- Build approach **B**: a small entity-component store.
- Each person's true look is **photoreal**; animated or stylised versions are made from it by the existing restyle tools.
- **Realistic films first** (short films, camera-take films, motion clips, stills); stylised film looks later.
- **Vaughn approves each voice** (the build pauses with candidates; the chosen one is fixed).
- **Hunyuan3D 2.0** bodies are acceptable for now; each person's log records the body's source.

## Goals

1. Every eligible agent becomes an entity with an **identity it drafted itself from its own record** (role, tools,
   runs, memories, outcomes): a fictional name, age, presentation, history, profession, skills, temperament.
2. People are then built **one by one** from a queue: photoreal look (reference views, likeness, face references),
   body (3-D model, rig, rigid bodies as data, poses from all angles), and a designed voice Vaughn approved.
3. One serializable record per person joins all parts, with a log of every build step and every use.
4. People keep doing their job as agents; study is added on top; other agents can ask them for help.
5. Realistic films and the walkable cities can cast any finished person.

## Non-goals

- A generated crowd. A general ECS engine (systems, queries, ticks). A physics simulation (rigid bodies are stored as
  data only). Stylised film looks for the cast (later phase). Real people's likeness or voice (people are fictional).

## Anti-goals

- People who are only a picture and a name, or whose identity ignores what the agent actually does.
- Look-alike or same-named people (many models reach for the same few "AI" names and faces).
- Anything published, posted, sent or released without Vaughn's approval.
- Study or self-design that runs unbounded (the 2026-12-05 delegation storm and swarm recursion are the failure modes):
  every self-design and study step is one bounded run marked as a fan-out run (it cannot delegate or start groups).
- Parts that silently disagree (a face not the same person across uses; a voice unlike the person).

## Constraints

- Local and free only: VoiceStudio on this PC; models through the model pool; painting, likeness training, 3-D and
  rigging on fraymus-home's worker (one card, `gpu.lock`). No paid APIs or cloud models.
- Card time: a full body is ~30–45 min of fraymus-home's card per person (views, likeness training, face references,
  3-D model, UniRig). About 60 eligible people ≈ 30–45 h, so bodies are built from a queue, a few per night, never two
  at once, skipped under resource pressure.
- Existing rules: every agent reaches every shared tool; outward tools carry approval; approvals fail closed; the
  delegation and fan-out limits of 2026-12-05 apply. Work is saved in permanent locations, pushed after a secret scan,
  CLAUDE.md, README inventories and `F:/Claude-Work/chandra-pending/PENDING.md` updated at the end of each phase.

## Approaches considered

- **A. Extend `series_cast`** — a cast entry belongs to one series; products/places keep another shape. Rejected.
- **B. Entity-component store** — chosen. Reusable, serializable, room to grow.
- **C. A general ECS engine first** — a framework before anything uses it. Rejected for now.

## The design

### Store (B)

- `entities` — id (`person--<slug>`), kind (`person`; `product`/`place` later), name, agent_id, status
  (`proposed → named → building → ready`, or `merged` / `left_out`), created_at, updated_at.
- One table per component (`data` JSON, `version`, `updated_at`), keyed by entity:
  - **identity** — name, age, presentation, history, profession, skills, temperament, interests; `grounded_in`: the
    agent facts it was drafted from (role, top tools, run counts, memory themes, quality mean).
  - **look** — a `series_cast` entry in a neutral, style-less series named **`cast`** (so a person is not tied to a
    show; shows refer to people), reference views, likeness LoRA, face references. Photoreal recipe.
  - **body** — 3-D model (clean + light), rig and clips, **rigid bodies** (one capsule per bone from the skeleton's joints,
    mass from height and build, joint limits per joint type — the rule documented), pose set (model sheet, 10 angles,
    plus clip poses), `source` (e.g. Hunyuan3D 2.0 + UniRig, with licence note).
  - **voice** — the VoiceStudio profile id and name, the design inputs, the fixed seed and reference sample once
    Vaughn chose it.
  - **mind** — the agent id (its existing manifest stays the mind), study allowance, last study, study notes are the
    agent's memories (category `study`).
  - **merge** — for a merged person: the agent ids folded in.
- `entity_log` — append-only (entity, component, action, detail, job, at): every build step, approval, change, study
  session and use.
- `exportEntity(id)` → one JSON (entity + components + log) plus a folder of every file it references (views, LoRA,
  models, voice sample); `importEntity` restores them and recreates the voice profile from its stored design, seed and
  sample.

### Who is in: eligibility and merging

- Eligible: every agent not retired. Retired agents get no entity (one is created if they are restored).
- **Duplicates** are found by meaning (the local embedding model over name + role + description, the same ranking the
  swarm now uses) plus overlap of their tools; candidate groups above a similarity threshold (set by measuring the
  known trio bridge-comm-v1 / bridge-communication-v1 / communication-bridge-v1) are **shown to Vaughn as a merge list
  before anything is merged**. A merge keeps one agent (the most active), copies the others' memories into it, and
  retires the others reversibly (`retired_by: 'merge'`); the person's `merge` component lists them.

### Phase 1 — every person names and describes themself (cheap; one model call each)

- For each eligible agent, one bounded run (fan-out marked) gets its own facts — manifest role and description, its
  top tools used, run and outcome counts, quality mean, memory themes — and drafts its identity and its **look answers**
  (the existing questionnaire: age, presentation, build, skin, hair, marks, generic outfit, accessories, manner) as
  JSON under a schema. Checks in code: name fictional (not a well-known person — the offline library is asked whether
  the full name is an article about a person), name unique across the cast, required fields present.
- All drafts are shown to Vaughn as one list to edit or approve; approved people become `named`.

### Phase 2 — bodies, one by one (queue)

Order: hand-written agents first (most active first), then machine-made. The first two are the best fits for the roles
Vaughn named — a **scientist** and a **trend analyst** (e.g. youtube_researcher) — chosen by the builder from roles and
activity. Per person, resumable, each step logged:

1. **Look** — the `cast` series entry from the approved look answers → reference views (existing turnaround path; the
   view check compares clothes, colours, hair, age) → likeness LoRA (`looks.cast_train`) → face references made with
   the LoRA (`looks.cast_faces`; the gate is the six close-ups agreeing with each other — the existing check).
2. **Voice** — two or three candidate profiles designed in VoiceStudio from identity (gender, age, pitch, style, accent
   — the only inputs its designer understands; temperament words do not reach it), each speaking a line the person
   wrote; the build **pauses for Vaughn to pick one**; the chosen profile is fixed (seed + reference sample stored).
   Chandra's three hard-coded voice allow-lists (`fraymus-os/voice-service.js`, `intelligence/narrator.js`,
   `media/make.js`, plus the check in `fraymus-os/registry.js`) become one shared list that includes cast voices.
3. **Body** — a full-body 3-D model from the front view (`looks.avatar`, Hunyuan3D) → `looks.model_prep` →
   `looks.character_rig` (UniRig when a worker is free) → rigid bodies computed → pose set (`looks.model_sheet`).
4. **Ready** — a short introduction clip, in their voice, of the person saying who they are (the proof the parts fit).

### Study (on their own; publish asks)

- Once a day per ready person (allowance in `mind`), one bounded run (fan-out marked) studies their field — new research
  items, library pages, trend findings relevant to their profession — and writes notes as `study` memories; logged.
  Skipped under resource pressure. People keep doing their normal agent work (goals, delegations) as today.
- Cast agents are **exempt from automatic retirement** (a person is not silently retired); their quality is still
  measured and shown.
- Publishing anything (post, stream segment, song) goes through approval as today.

### Using them

- **Realistic films**: the Looks makers that take a cast today (`looks.generate`, `looks.motion`, `looks.from_take`,
  `looks.short_film`) accept a person id and use its look component.
- **Cities**: a ready person can be placed in a walkable city (body component).
- **Voice**: narration and their own lines use their voice.
- **Other agents**: delegate to the person's agent, within the delegation limits.
- **Trend tools**: the trend analyst's craft includes `trends.*`; two small agent tools are added for the watched
  YouTube channels and the world pollers (today REST only).
- **Cast panel**: people, parts and build state, the merge list and identity list for approval, voice candidates to
  pick, the log, export.

## Left to the builder

- Exact columns, indices and JSON schemas; the self-design prompt; the similarity threshold (measured as stated); the
  rigid-body rule; panel layout; which hand-written agents fit "scientist" and "trend analyst".

## Claude's calls (for Vaughn to check while reading)

- The neutral `cast` series for looks (instead of one entry per show).
- Cast agents exempt from automatic retirement; they keep their normal agent work.
- A merge is shown to Vaughn before it happens and is reversible.
- Export carries the files (a complete package), not references only.
- Phase 1's identity drafts are approved as one list, not one by one.
