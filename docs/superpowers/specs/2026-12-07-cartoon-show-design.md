# Cartoon show — Dan Kieft's animated-show method on Chandra's own tools

Date: 2026-12-07. Status: design. Approach A approved; this document awaits approval.

## Intent

Vaughn pasted Dan Kieft's *How To Make Your Animated Cartoon Show with AI* workflow. His earlier Dan Kieft
videos became the series bible, character LoRAs and turnaround sheets (`docs/WORLD-TO-FILM-OUTLINE.md` §9–13). The
aim is the same here: absorb the **method** into Chandra with local, free tools — not use Higgsfield, Seedance,
Nano Banana or Fish Audio — and prove it by making a short two-part cartoon end to end through Chandra's own tools.

His method, in eight steps: (1) one written 2D-sitcom master style (STYLE + FINISH blocks pasted unchanged into every
prompt, plus per-asset EXCLUSIONS); (2) four supporting prompt skills — character sheet, location plate, prop
sheet, animation prompt; (3) story beats, then a shot list; (4) character sheets (outfit change = an edit that keeps
everything else); (5) location plates; (6) prop sheets; (7) a scene still that combines sheets, plate and props with
explicit scale checks — the start frame; (8) video in ~17 s parts with two voices; a mouthless robot keeps its head
still while it talks; part 2 starts from a close-up of part 1.

## Goals

- A **2D-cartoon series** whose style is written by us (traits only), shown in a few original reference stills we
  paint, and measured into the series bible like every other series.
- **Sheets** made in that series' style: character sheet (front, three-quarter, side at one scale, plain grey
  backdrop, head-height guide lines), prop sheet (two views at one scale), location plate (an empty set at a fixed
  camera with the open acting area named). Each sheet panel is checked by the local vision model against its
  description, with a check that accepts flat 2D cartoon art.
- An **outfit edit**: change one thing on a character sheet and keep everything else.
- A **scene still** assembled from the sheets, the plate and the props at measured scale, then unified in one light
  repaint. That still is the shot's start frame.
- A **dialogue film**: story beats → shot list (speaker, line, voice, camera, numbered actions, consistency notes)
  → scene stills → Wan 2.2 i2v per shot on fraymus-home → each line recorded in its assigned voice and laid under its
  shot → parts joined, series grade, sound pass. Part 2 starts from a close-up of part 1's last shot.
- **"Cold Storage"**, two parts: a man and his robot; a forgotten 2010 laptop with Bitcoin on it that the robot sold.
- Every step's output on the shelf with provenance; tests for the new code; a CLAUDE.md section.

## Non-goals

- Lip sync. Wan 2.2 has no audio input. The robot has no mouth; the man speaks with his face turned away or off
  screen (Vaughn approved). Where his face is seen while he talks, the mouth will not match the words — said, not
  hidden.
- New downloads. Everything uses models already on fraymus-home (SDXL base, Animagine XL 4.0, Wan 2.2 TI2V 5B,
  U²-Net) and VoiceStudio on this PC. If a step proves impossible without a new model, stop and ask.
- 17-second Wan clips. Wan 2.2 5B makes ≤ 5 s a clip (121 frames); a "part" is several shots joined.
- A UI panel. Tools + routes + the existing Creation Studio pattern are enough for this round.

## Anti-goals (it would be a failure even if it ran)

- A look copied from a real show, or any show, character or creator named in a prompt or a recipe's prompt text.
- Characters that change between shots (different robot body, different man) — the method exists to prevent that.
- A film whose voices drift from their speakers, or whose lines run past their shot unannounced.
- Claims the checks did not make (e.g. "lip-synced", "consistent") — results say what was measured.

## Constraints

- No paid or `:cloud` services; downloads need Vaughn's OK; real faces/voices only with consent.
- fraymus-home's card is shared with the cast builder (night) and Looks jobs: check `/api/cast/builder` and open
  Looks jobs before any heavy run; heavy renders in daytime.
- The live server runs from this checkout: commit and push every finished piece in `server/` and `client/src`;
  never leave uncommitted edits there. Restarts only through session `local_bd1b1cdf`.
- `server/media/looks/index.js` is ~1,800 lines: new work goes in new modules.
- Scratch work in `F:\Claude-Work\cartoon-show\`.

## Approaches considered

- **A. Painted sheets with a cartoon-aware check; scenes composed from cut-outs, then one light repaint** (chosen).
  Closest to Dan's method, uses only installed models. Risk: Wan 2.2 5B on flat cartoon art may soften lines or let a
  character drift within a clip — measured on the first shot before committing to the rest.
- **B. Characters as our own vector puppets** (the flat look's kit): identity cannot drift and the man's mouth could
  follow the audio (real lip sync), but it looks like Chandra's vector kit, not a painted show, and skips the
  image/video-model method being absorbed.
- **C. A + a drawn mouth over the man's face**: looks pasted on unless the head holds still; extra work for one fix.

Vaughn chose A (via the "Write it, paint refs" choice and approval of my recommendations).

## Mapping — his step → Chandra

| Step | Exists | New |
|---|---|---|
| 1 Master style | series bible: STYLE/FINISH/EXCLUSIONS, `measureStyle`, `styleMatch`, grade LUT | an original recipe `sitcom-2d` (traits only) to paint 4–6 reference stills; a series "Cold Storage" made from them with our written notes |
| 2 Four prompt skills | `withSeries()`, cast `QUESTIONS`, `describeCast()` | prompt builders for the three sheets and the animation prompt (pure module) |
| 3 Story | pool model JSON with retries (shortfilm-plan pattern) | `cartoonEpisodeMessages` / `checkEpisode`: beats → per-part shot list |
| 4 Character sheet | `splitFigures`, `cropBox`, `readView`, `judgeView` (photo-only) | sheet painter for 2D style; `judgeCartoonView` (accepts cartoon, refuses photo/3-D); head-height guide lines drawn by us after painting |
| 4b Outfit change | inpaint worker kind, `inpaintInput` | an outfit edit: mask the body below the head on each panel, repaint only that, re-check |
| 5 Location plate | `looks.generate` + series | plate painter: empty set, fixed camera, no people; vision check "no person in frame"; the acting area stored as a box |
| 6 Prop sheet | cast `product` kind | two views at one scale on one picture, split + checked |
| 7 Scene still | U²-Net matte (worker), `layersWork`, inpaint (img2img with full mask) | `composeScene`: cut-outs placed in the plate's acting area at heights from the cast's stated sizes (scale table recorded), contact shadows, then one repaint at low denoise; checks: every character still readable (vision), scale ratios within tolerance, `styleMatch` to the series |
| 8 Video | Wan i2v on worker (`startMotion` path), `joinShots`, `gradeToSeries`, `addSoundPass`, VoiceStudio | per-shot motion prompts from the animation prompt; lines recorded per speaker voice and laid under shots (`buildSoundtrack` style), shot length = max(clip, line + pad), a clip shorter than its line is held on its last frame; part 2 starts from a close-up crop of part 1's last frame; parts joined into the episode |

## The pieces

New modules (names are the builder's, shapes are the design):

- `server/media/cartoon/plan.js` (pure): the `sitcom-2d` style traits; sheet, plate, prop and animation prompt
  builders; episode/shot-list prompt + checker; scale table; `judgeCartoonView`; soundtrack timing.
- `server/media/cartoon/index.js`: jobs (one at a time, like Looks): `cartoon.style` (paint refs → series),
  `cartoon.sheet` (character | prop | location), `cartoon.outfit`, `cartoon.scene`, `cartoon.episode` (story →
  storyboard-only or full film), status. Uses `pickWorker`/`runOnWorker`, writes `data/creations/<job>/` and the
  shelf with `noteMedia` provenance (ops `cartoon-ref`, `cartoon-sheet`, `cartoon-scene`, `cartoon-part`,
  `cartoon-episode`).
- Sheets become cast entries of the series (`createCast` + `setCastViews`), so `requireCast`/`castPrompt` and the
  rest of Looks see them.
- Routes under `/api/cartoon/*` and fleet tools `cartoon.*` (`ownsReply` on the starting tools; nothing outward-
  facing, so no approvals).
- Tests: the pure module fully (prompt texts carry STYLE/FINISH unchanged and no show names; checker refusals;
  `judgeCartoonView` both ways; scale table; soundtrack timing incl. a line longer than its clip), plus one job test
  with a stand-in worker and stand-in VoiceStudio.

## Order of work, with a gate

1. Pure module + tests. 2. Style refs → series (one real run, look at the pictures). 3. One character sheet
(the robot), checked. **Gate:** one Wan clip from a hand-made scene still of the robot — measure line softness and
drift; if flat art fails badly, stop and report before building the rest. 4. Man sheet, prop sheet (laptop),
location plate. 5. Scene compositor. 6. Episode: story → storyboard → film, part 1 then part 2. 7. CLAUDE.md
section, `npm run skills:sync`, `PENDING.md`.

## Voices

Robot: VoiceStudio `overlord`. The man: a synthetic VoiceStudio voice already used for the cast (not a cloned real
person) unless Vaughn names another. `vaughn-one` is Vaughn's own cloned voice and is used only if he says so.

## Calls made after the builder check (Claude's, for Vaughn to check)

- **Written style is STYLE.** The series is created with `describe: false`; the `sitcom-2d` traits go in as its
  notes, and only the palette, key and contrast are measured from the painted refs. The vision model does not
  describe the refs, so no show name can enter STYLE through it. A test greps the stored STYLE for show names.
- **Story and characters are written by the pool model from the premise**, within fixed limits: the man (a person,
  30s–40s), the robot (no mouth, a face screen or visor), names invented and original, a light comic tone, the
  ending is the reveal and its fallout. The storyboard (every scene still, the lines and the voices) is put on the
  shelf and reported before motion starts; filming continues unless Vaughn stops it.
- **Gate outcomes.** Clean → go on. Softened or drifting but readable → one round of fixes (more steps, a
  lower-motion prompt, a camera held still), then go on with whichever is better and say what was measured. Fails
  badly (the robot's shape changes, or lines dissolve) → stop and report.
- **No character LoRA this round.** Identity comes from the sheets and the scene stills. A shot that drifts is
  re-filmed once on a new seed, then reported. A cartoon LoRA is a follow-up if drift is the main fault.
- **Restarts.** New routes and tools go live through session `local_bd1b1cdf` after a committed, pushed piece.
  Card jobs run through the live server (a scratch process is invisible to the model pool and caused a stall on
  2026-12-05).
- **The outfit edit is shown working on its own** (a job and a test). The episode doesn't need a change of clothes.
- **Scale and checks.** Heights are numbers in the cast answers (the robot about 0.6 of the man's height).
  `judgeCartoonView` counts one figure, person or robot.

## Left to the builder

Exact module/function names; which checkpoint (SDXL base vs Animagine) paints the style refs best (try both on one
seed, keep the one whose refs read as flat 2D); sheet layout geometry; repaint denoise; shot count per part (≈ 4–5
shots for ~17 s); how scene stills are cached for redo.
