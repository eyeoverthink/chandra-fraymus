# Cartoon Show Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Dan Kieft's eight-step animated-show method on Chandra's own offline tools, proven by a two-part
"Cold Storage" cartoon made end to end.

**Architecture:** A pure module `server/media/cartoon/plan.js` holds every decision that needs no machine (style
text, prompt builders, checks, scale, timing). `server/media/cartoon/index.js` runs jobs on the existing Looks queue
(one card job at a time), paints on fraymus-home through the existing worker kinds (`stills`, `inpaint`, `matte`,
`i2v`), voices lines through VoiceStudio, and stores sheets as cast entries of a series. Job functions take their
machine dependencies as an injectable `deps` object so tests run with stand-ins.

**Tech Stack:** Node ESM, better-sqlite3, sharp, ffmpeg, existing worker kinds, VoiceStudio `/v1/audio/speech`,
`node:test`.

**Spec:** `docs/superpowers/specs/2026-12-07-cartoon-show-design.md`

## Global Constraints

- Work on branch `cartoon-show` in `.claude/worktrees/cartoon-show`; never commit, rebase or push `master` from here.
- No paid or `:cloud` services; no downloads; models already on fraymus-home only.
- No show, character, studio or creator name in any prompt, recipe text or stored STYLE (`namesAShow` guards it).
- Before any live card run: `GET /api/cast/builder` not busy and no running Looks job; heavy runs in daytime.
- Robot voice `overlord`; man voice = a synthetic cast voice from `allowedVoices()`, never `vaughn-one` unless Vaughn says so.
- Robot: no mouth. Man: speaks with his face turned away or off screen.
- Every saved file gets `noteMedia` provenance (ops `cartoon-ref`, `cartoon-sheet`, `cartoon-outfit`, `cartoon-scene`, `cartoon-shot`, `cartoon-part`, `cartoon-episode`).
- Live card runs go through the live server (after a restart by session `local_bd1b1cdf`), never a scratch process.
- Scratch output in `F:\Claude-Work\cartoon-show\`.

## Review Focus

- A sheet painted as one blob with no gaps between figures → the job fails saying "found N figures, wanted 3", never stores a partial sheet as complete.
- The vision model is busy or returns non-JSON for a panel → that panel counts as unchecked and the sheet fails with the reason; no panel is kept unchecked.
- A line longer than its Wan clip (5 s max) → the shot's video is held on its last frame for the rest of the line, and the timeline says so.
- A shot list naming a character, prop or location that has no sheet → the episode job refuses before any card work, naming what is missing.
- VoiceStudio down mid-episode → the job fails with the voice error; it does not swap in another voice.

---

### Task 1: Pure plan module — style, prompts, checks, scale, timing

**Files:**
- Create: `server/media/cartoon/plan.js`
- Test: `test/cartoon-plan.test.js`

**Interfaces:**
- Produces:
  - `SITCOM_2D: { style: string, finish: string, exclusions: string }` — written traits only: thick even dark outlines, simple rounded shapes, large white oval eyes with dot pupils, flat fills with at most one cel shadow, limited warm palette; FINISH = broadcast softness, faint halo on outlines, fine grain, restrained compression.
  - `namesAShow(text) -> string|null` — returns the first show/creator name found (reuse the franchise list behind `cleanSubject` in `looks/recipes.js`, plus recipe aliases), else null.
  - `refPrompts(n=5) -> Array<{prompt, negative}>` — n original scenes (a kitchen, a street, two characters talking, a close-up, an object) each `= scene + ' ' + style + ' ' + finish`.
  - `characterSheetPrompt(desc, series) -> {prompt, negative, width:1536, height:768}` — "three views of the same character side by side with wide gaps: front, three-quarter, side profile, same scale, plain mid-grey background"; series STYLE/FINISH appended unchanged via `withSeries`.
  - `propSheetPrompt(desc, series)` — two views (front, side), same scale, grey, 1536×768.
  - `locationPlatePrompt(desc, series)` — "empty set, no people, fixed camera at eye level", 1344×768.
  - `animationPrompt(shot) -> {prompt, negative}` — camera line, numbered actions, performance, "mouthless robot keeps its head still while it talks" when speaker is the robot, "the man faces away from the camera" when the man speaks; negative holds morphing, melting, extra limbs, text, photo, 3d render.
  - `CARTOON_VIEW_PROMPT: string` — asks the vision model for JSON `{figures: number, kinds: ['person'|'robot'|'object'], style: 'cartoon'|'illustration'|'anime'|'photograph'|'3d render', facing, colours: {part: colour}}` (the photo reader `readView` has no robot field).
  - `judgeCartoonView(seen, description, {kind}) -> {ok, problems[]}` — reads that shape: exactly one figure (person or robot; a product sheet panel: one object); style must match /cartoon|illustration|anime|2d/; refuses /photo|3d|render/; colour checks reuse `coloursAgree`/`colourFamily` from `looks/turnaround.js`.
  - `scaleFor(cast) -> Map<name, heightShare>` — man 0.62 of plate height, robot 0.6 × man, props from their `size` answer in cm against man 180 cm.
  - `shotTimeline(shots) -> Array<{start, clipSeconds, lineSeconds, holdSeconds, seconds}>` — `seconds = max(clipSeconds, lineSeconds + 0.4)`, `holdSeconds = seconds - clipSeconds` when positive.

- [ ] **Step 1: Write failing tests** in `test/cartoon-plan.test.js`:
  - `every prompt carries STYLE and FINISH unchanged and names no show` — for refPrompts, all three sheet prompts and animationPrompt: `includes(SITCOM_2D.style)`, `includes(SITCOM_2D.finish)`, `namesAShow(p.prompt) === null`.
  - `namesAShow finds a franchise name` — `namesAShow('in the style of the simpsons') !== null`.
  - `judgeCartoonView` — `{figures:1, kinds:['person'], style:'cartoon'}` ok; same with `style:'photograph'` not ok with a problem matching /photo/; `{figures:2, …}` not ok; `{figures:1, kinds:['robot'], style:'cartoon'}` ok for kind character.
  - `animationPrompt for the robot speaking says head still; for the man says faces away`.
  - `shotTimeline holds a long line` — `[{clipSeconds:5, lineSeconds:7}]` → `seconds` 7.4, `holdSeconds` 2.4; `[{clipSeconds:5, lineSeconds:2}]` → `seconds` 5, `holdSeconds` 0; starts accumulate.
  - `scaleFor` — robot share = 0.6 × man share within 0.001.
- [ ] **Step 2:** `node --test test/cartoon-plan.test.js` → FAIL (module missing).
- [ ] **Step 3:** Implement `server/media/cartoon/plan.js` (pure; imports only `looks/turnaround.js`, `looks/recipes.js`, `series.js withSeries`).
- [ ] **Step 4:** `node --test test/cartoon-plan.test.js` → all pass.
- [ ] **Step 5:** Commit `feat(cartoon): pure plan module — style, sheet prompts, cartoon view check, timing`.

### Task 2: Story — beats then a shot list per part

**Files:**
- Modify: `server/media/cartoon/plan.js`
- Test: `test/cartoon-plan.test.js`

**Interfaces:**
- Produces:
  - `episodeMessages(premise, {parts=2, cast, feedback=''}) -> messages[]` — asks for JSON `{title, characters:[{name, kind:'person'|'robot', answers:{...}}], props:[{name, answers}], locations:[{name, answers}], beats:[string], parts:[{shots:[{location, cast:[names], props:[names], camera, actions:[string], speaker, line, closeUp?:bool}]}]}`; limits from the spec (man 30s–40s, robot with a face screen and no mouth, light comic tone, ending = the reveal); 4–5 shots a part; lines ≤ 18 words.
  - `checkEpisode(raw) -> {ok, episode?, problems[]}` — refuses: not 2 parts, a part outside 3–6 shots, a shot naming an unknown character/prop/location, a line over 18 words, a speaker not in the shot's cast, any `namesAShow` hit, a robot with a mouth in its answers.

- [ ] **Step 1:** Tests: a valid stand-in reply passes; each refusal above has one test with its problem text matched.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(cartoon): episode beats and shot-list check`.

### Task 3: Expose the machine helpers the jobs need

**Files:**
- Modify: `server/media/looks/index.js` — export the existing `enqueue` as `enqueueLook`, `paint` as `paintStills`, `joinShots` (rename-free export), `layersWork`.
- Modify: `server/media/make.js` — `export { speakWithVoiceStudio }`.
- Test: `test/looks.test.js` (append) — `typeof enqueueLook/paintStills/joinShots/layersWork === 'function'`; `test/make-looks.test.js` unaffected.

- [ ] **Step 1:** Append the export test → FAIL. **Step 2:** Add the exports (no behaviour change). **Step 3:** `node --test test/looks.test.js` → PASS.
- [ ] **Step 4:** Commit `refactor(looks): export queue, painter, joiner, layers and VoiceStudio speaker for the cartoon jobs`.

### Task 4: Style job — paint references, make the series

**Files:**
- Create: `server/media/cartoon/index.js`
- Test: `test/cartoon-jobs.test.js` (sets `CHANDRA_DATA_DIR` to a temp dir before imports, like `test/series.test.js`)

**Interfaces:**
- Consumes: `refPrompts`, `SITCOM_2D`, `namesAShow` (Task 1); `enqueueLook`, `paintStills` (Task 3); `createSeries` from `series.js`.
- Produces: `startCartoonStyle({name='Cold Storage', checkpoint=null, count=5, deps}) -> job` → result `{series, refs:[file], checkpoint}`. `deps = {paint: paintStills, createSeries}` default.
  - Paints `count` refs (if `checkpoint` names Animagine, pass it per item), saves with op `cartoon-ref`, then `createSeries({name, refs, notes: style+finish, exclusions: SITCOM_2D.exclusions, describe:false})`; refuses if the stored series style contains a `namesAShow` hit.

- [ ] **Step 1:** Test with stand-in `paint` returning flat-colour PNGs: the series exists, `describe` was false, its `notes` contain `SITCOM_2D.style`, it has `measured` palette, and refs count = 5.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(cartoon): style job paints original references into a series`.

### Task 5: Sheets — character, prop, location, and the outfit edit

**Files:**
- Modify: `server/media/cartoon/index.js`
- Test: `test/cartoon-jobs.test.js`

**Interfaces:**
- Consumes: Task 1 prompts and `judgeCartoonView`; `splitFigures`, `cropBox` from `looks/turnaround.js`; `readCartoonView(bytes, {fetchImpl})` (new here: `readView`'s retry pattern with `CARTOON_VIEW_PROMPT`); `createCast`, `setCastViews`, `describeCast` from `series.js`; `inpaintInput` and worker kind `inpaint`.
- Produces:
  - `startCartoonSheet({series, kind:'character'|'product'|'location', name, answers, deps}) -> job` → result `{cast, sheet, views:[file], checks:[{view, ok, problems}]}`. Character: 3 panels expected; product: 2; location: 1 (no split; check = vision reads no person). Up to 3 painting attempts on new seeds; a sheet is kept only when every panel passes. Head-height guide lines (head top, chin, waist, feet of the front view) are drawn by sharp onto the stored sheet, never into the views. `deps = {paint, readCartoonView, pickWorker, runOnWorker}`.
  - `startCartoonOutfit({cast, outfit, deps}) -> job` → new cast entry `<name> (<outfit>)` whose views are the old views with the body below the head repainted through `inpaint` (denoise 0.55, prompt = description with the outfit replaced); each repainted view re-checked; head region must be unchanged (mean abs diff < 3 over the head box).

- [ ] **Step 1:** Tests with stand-ins: a painted 3-figure sheet → cast with 3 views; a 1-blob sheet → error "found 1 figure(s), wanted 3"; `readCartoonView` returning `{style:'photograph'}` for one panel → after 3 attempts, error lists that problem; `readCartoonView` throwing → panel unchecked → error; outfit edit keeps head pixels (stand-in inpaint changes only below the head).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(cartoon): character, prop and location sheets with a cartoon view check; outfit edit`.

### Task 6: Scene still — compose at scale, then one light repaint

**Files:**
- Modify: `server/media/cartoon/plan.js` (pure placement), `server/media/cartoon/index.js` (job)
- Test: `test/cartoon-plan.test.js`, `test/cartoon-jobs.test.js`

**Interfaces:**
- Produces:
  - `placeFigures(plate:{w,h, area:{x,y,w,h}}, figures:[{name, heightShare, aspect}], {order}) -> [{name, x, y, w, h}]` — feet on the acting area's floor line, left-to-right in `order`, no overlap, heights = share × plate h.
  - `startCartoonScene({series, location, cast:[ids], props:[{id, holder?}], view='front'|'three-quarter'|'side'|'back', deps}) -> job` → result `{still, placements, scale:{asked, measured}, styleMatch, checks}`. Cut-outs via `cutOutOnWhite`; contact shadow = blurred ellipse under each figure; repaint via worker `inpaint` with a full mask at denoise 0.35; checks: measured height ratios within 15 % of asked (on the matte boxes of the repainted still), `styleMatch(still, series).ok`, vision reads the expected number of figures. A `back` view uses the side view mirrored when no back view exists, and the job says so.
- [ ] **Step 1:** Pure tests for `placeFigures` (no overlap; robot height = 0.6 × man; feet on floor line). Job test with stand-ins: scale check fails when the stand-in repaint shrinks a figure by 30 %.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(cartoon): scene stills composed at measured scale with one light repaint`.

### Task 7: Routes and tools; first live runs and the gate

**Files:**
- Modify: `server/media/cartoon/index.js` — `createCartoonTools()` (`cartoon.style`, `cartoon.sheet`, `cartoon.outfit`, `cartoon.scene`, `cartoon.episode`, `cartoon.status`; starters `ownsReply`), `installCartoonRoutes(app)` under `/api/cartoon/*` (POST per starter, 202; `GET /api/cartoon/jobs/:id` via `lookJob`).
- Modify: `server/media/make.js:1186` area — call `installCartoonRoutes(app)` after `installLooksRoutes(app)`; `server/app.js` — `addFleetTools(createCartoonTools())` beside `createLooksTools()`.
- Test: `test/cartoon-jobs.test.js` — tools list has the six names; a POST with an unknown series answers 404 JSON `{error}`.

- [ ] **Step 1–4:** Test → FAIL → implement → PASS; full `npm test` green.
- [ ] **Step 5:** Commit; merge `cartoon-show` into master only through the session that owns master (message `local_e48c6968`), then ask `local_bd1b1cdf` for a restart.
- [ ] **Step 6 (live, daytime, card free):** `POST /api/cartoon/style` with Animagine and with SDXL base on one seed; keep the checkpoint whose refs read as flat 2D (look at them); robot character sheet; a location plate; one scene still of the robot alone.
- [ ] **Step 7 — Gate:** `POST /api/looks/motion` on that still with `animationPrompt` text, 5 s. Measure: outline sharpness (mean Sobel magnitude first vs last frame, ≥ 0.7 kept) and robot drift (U²-Net matte box IoU first vs last ≥ 0.6). Clean → go on; softened/drifting but readable → one fix round (steps 30, camera held still, lower motion) and keep the better; fails badly → stop and report. Record numbers in `F:\Claude-Work\cartoon-show\gate.md`.

### Task 8: Episode — story → storyboard → film, two parts

**Files:**
- Modify: `server/media/cartoon/index.js`
- Test: `test/cartoon-jobs.test.js`

**Interfaces:**
- Consumes: `episodeMessages`/`checkEpisode` (Task 2), `startCartoonSheet` (5), scene builder (6), `animationPrompt`, `shotTimeline` (1), `joinShots`, `gradeToSeries`, `addSoundPass`, `speakWithVoiceStudio`, `allowedVoices`.
- Produces: `startCartoonEpisode({series, premise, storyboardOnly=false, from=null, voices={robot:'overlord', man:null}, deps}) -> job` → result `{episode, storyboard, parts:[file], film, timeline, voices}`.
  - Writes the story (pool model JSON, ≤ 3 attempts with problems fed back), creates any missing sheets, builds every scene still, writes `data/creations/<job>/episode.json` and a storyboard sheet (op `cartoon-scene`); `storyboardOnly` stops there; `from` resumes from `episode.json`.
  - Per shot: i2v ≤ 5 s from the scene still (part 2's first still = a 1.6× close-up crop of part 1's last frame, upscaled to the Wan size), held on its last frame for `holdSeconds`; line recorded in the speaker's voice (refuse a voice not in `allowedVoices()`); timeline from `shotTimeline`; per part: join, lay lines at their starts, grade to series, sound pass; then join parts with a 0.35 s fade (op `cartoon-episode`). A shot whose robot drifts (gate measure) is filmed once more on a new seed, then reported.
- [ ] **Step 1:** Tests with stand-ins: an episode naming an unknown location is refused before any paint/i2v call; VoiceStudio stand-in failing → job error names the voice; a 7 s line on a 5 s clip → timeline hold 2.4 and the part's duration = sum of shot seconds ± 0.1; part 2's start still differs from part 1's last scene still and equals the close-up crop size.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; `npm test` green.
- [ ] **Step 5:** Commit; hand to master owner for merge; restart via `local_bd1b1cdf`.

### Task 9: Make "Cold Storage", document, close out

- [ ] **Step 1 (live):** `POST /api/cartoon/episode {series, premise: "Cold Storage: a man and his robot; a forgotten 2010 laptop with Bitcoin on it, which the robot sold", storyboardOnly:true}`; look at the storyboard; then `from: <job>` to film. Keep scratch notes in `F:\Claude-Work\cartoon-show\`.
- [ ] **Step 2:** Watch the film; write what was measured and what looks wrong (mouths, drift, softness) in the section below.
- [ ] **Step 3:** Add a "Cartoon show" section to `docs/archive/CLAUDE-HISTORY.md` (the subsystem inventory now lives there) and one line under Core Subsystems in `CLAUDE.md`; `npm run skills:sync`; update `F:\Claude-Work\chandra-pending\PENDING.md`.
- [ ] **Step 4:** Commit docs; scan the diff for secrets; hand to the master owner.
