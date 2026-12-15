# World → film: using Chandra's 3D worlds as the set for well-designed video

## Chandra city → Mender interchange

Build a new NOMAD city, record a camera take, and select **Show take JSON** in the city. Copy the selected text into
**Creation Studio → Export a city take to Mender**, then download the interchange JSON. A saved take file can also be
selected there. The copy path works under the site sandbox, which blocks the page's ordinary download link.

The version 1 `chandra-mender-world` file contains static renderer-derived triangle meshes, the original
`chandra-take` and the complete city snapshot. Coordinates are metres, x east, y up, z south; camera FOV is vertical
in radians and samples retain their original timestamps. The SHA-256 on the take and site identifies the exact
`city.json` snapshot bytes; it is not a signature or a hash of the exported mesh. The exporter also checks the city
renderer revision and rejects unbound takes, older cities without a snapshot, mismatched snapshots and changed
renderers. Rebuild the city and record a new take in those cases.

This is a static interchange, not a native editable Mender scene or a lossless visual round trip. Traffic, figures,
weather, live changes, signs and their text, shader details, lighting and textures are excluded. Ground colours are
flattened per triangle and road centerlines are solid. Original map polygon holes were already omitted by Chandra,
and some building heights are estimates. Attribution and these limitations accompany the export. Unsupported or
over-limit geometry is rejected rather than silently truncated. Self-intersecting or self-touching map polygons use
the renderer's existing fan fallback where needed; triangles can overlap or be degenerate, and the export reports
the affected polygon and fallback counts. The recorded geographic centre is rounded to four decimal places and is
not an exact georeferencing transform. Elevation grids, when present, come from AWS Open Data Terrain Tiles
(Terrarium).

**Real-data check (2026-12-08):** A San Francisco city from four NOMAD California z15 tiles and an elevation grid
exported 1,512 buildings, 968 road pieces and a real camera take. The page and snapshot were assembled in isolated
test storage from `cityData`; this did not exercise the complete world-job or model pipeline. Headless Chromium
recorded the camera with automated movement and turning, yielding seven samples over 2.94 seconds with software
WebGL. Mender imported the resulting 135,231 triangles and seven samples, then reproduced the midpoint viewport
after save and reopen. This verifies interchange and camera replay, not pixel parity with Chandra or a human-operated
recording. The export disclosed 161 intersecting or self-touching polygons and 25 renderer fan fallbacks.

**Production-job check (2026-12-09):** An isolated Chandra server completed a normal San Francisco world job using
the NOMAD California archive and Terrarium elevation (1,533 buildings, 926 road pieces). Its built-in browser checks
passed. Automated Chromium keyboard input recorded a moving and turning take from the generated site; the HTTP export
produced 135,114 triangles and 22 samples. Mender imported the artifact, checked the converted mesh coordinates and
indices, retained the original handoff bytes, and reproduced its midpoint viewport after save and reopen. This does
not verify pixel parity with Chandra, authenticate the original map bytes, or represent a human-operated recording.

2026-12-04. Vaughn's question: Dan Kieft's method (Claude + Blender + an AI video model) uses a 3D scene as the
*reference* for an AI video, so camera, layout and characters stay under control. Chandra now builds walkable
worlds and cities, has Blender on fraymus-home, and several free models. Should Chandra absorb the method, free
or on an existing subscription? This outline is what was read, what it means, and a plan.

## 1. What was read

| Source | What it is |
|---|---|
| Dan Kieft, *Claude + Blender Got Even Better for Making AI Videos (NEW Method)*, 4 Dec 2026, 15:12, 15K views (transcript read) | Claude builds a block scene in Blender via MCP; an iPhone becomes the Blender camera through the Higgsfield plugin; the recorded take is the reference for Seedance 2.5 or Magi 2 |
| Dan Kieft, *Claude + Blender Is The Best Way To Make AI Videos (Full Course)*, 2 weeks old, 639K views (transcript read) | The full workflow: block scene → screenshots restyled into "visual anchors" → reference video + anchors + voice clips → Seedance 2.5 |
| Dan Kieft, *How To Make Your Own AI Cartoon Show*, 181K views (chapters read) | Series consistency: a project with a "master style" skill, story by dictation, character sheets, location plates, scene assembly |
| Channel @Dankieft (341K subscribers) | Recent titles: Seedance 2.5 guides (787K), a GTA-style trailer, cinematic ads, a tier list of video generators, a cheaper generator ($0.08/s) vs Seedance |
| github.com/omidvarnia/Open-Higgsfield-AI | MIT web UI (Vite, vanilla JS) over **Muapi.ai, a paid API** — 200+ hosted models. A fork of Anil-matcha's repo, 33 stars, last commit Feb 2026. Nothing runs locally |

## 2. The method, stripped to its logic

1. **The idea first.** Dictate it, have a model turn it into a scene prompt, iterate before building ("this takes 20–30 minutes, so think first").
2. **A bare block set.** Low-poly blocks: block bodies, block heads, no arms, few props. Too much detail is *copied* by the video model as blocky texture; the video model fills in detail later. One keyframe only, so the camera can act the take.
3. **A human camera.** The phone's gyro drives the Blender camera (walk mode, joystick, zoom, focal length, aspect 21:9 / 16:9 / 9:16, reset pose, re-take as often as needed). His claim, shown side by side: a hand-held path feels human; a generated path feels "too perfect … robotic".
4. **Render the take** as a plain grey (clay) video.
5. **Visual anchors.** Screenshots of the block set are restyled into realistic or cartoon stills (image edit model); with character sheets they lock the look.
6. **Generate.** Reference video + anchors + character sheets + voice clips + a prompt saying "follow video 1's camera path, framing and timing" → Seedance 2.5 (or the cheaper, slower Magi 2). Match the duration.
7. **For series:** a master style skill and per-asset skills (character sheet, location plate) so every episode matches.

What makes it work: **the 3D set carries geometry, camera and timing; the model only paints.** That separation is
what gives consistency across shots, which prompting alone does not.

## 3. Chandra already has most of the chain

| Step in the method | Chandra today | Gap |
|---|---|---|
| Idea → scene prompt | Make writers, chains, episode outlines (qwen3:14b), facts grounding | none |
| Block set | Walkable worlds (`page-kit/terrain.js`), real-street cities (`page-kit/city.js`: buildings, streets, signs, traffic, weather, lights), Hunyuan3D meshes (`looks.avatar`) | no scene-from-a-story builder; no characters *placed and animated* in a set |
| Human camera | Pages already walk/fly with keys and drag; `ChandraTerrain`/`ChandraCity` expose state hooks | no **camera path recorder**, no phone gyro |
| Clay render | Headless Chromium already drives the pages for checks; Blender 5.3 is installed on fraymus-home | no frame export; no depth/edge passes |
| Visual anchors | SDXL / Animagine stills, inpaint worker, 22 looks, style recipes, Depth Anything V2 | no strong *image edit* model ("make this screenshot realistic") |
| Characters | Hunyuan3D 3-D figures, flat/stick cast, forged sprites, layers (cut-outs) | no character sheet tool for realistic people |
| Video from reference | **Wan 2.2 TI2V 5B** (image → video) on fraymus-home | **no video-to-video with a control video** — the core missing piece |
| Voices | VoiceStudio: `vaughn-one`, `overlord`, cloned | none |
| Music | ACE-Step 1.5 | none |
| Series style | Style recipes (`looks/recipes.js`), Make chains, episodes | none |
| Checks | Film checks, seam check, motion score, card ledger | no check that the output *followed* the reference camera |

## 4. Two paths

### A. Free, local (recommended as the default)

- **Set:** Chandra's worlds and cities for exteriors; **Blender headless** (`blender -b -P script.py` on fraymus-home) for interiors and props, driven by a Chandra script generator, not a paid plugin. Open-source Blender MCP servers exist; a plain bpy script is simpler, testable and needs no extra tool.
- **Camera:** record the camera path in the page: keyboard/drag today, **phone gyro tomorrow** — the page opened on the phone over the tailnet (`DeviceOrientationEvent`; iOS needs HTTPS, which `tailscale serve` provides). Save the path as JSON (time, position, yaw, pitch, focal length) so a take can be replayed, smoothed, or rendered at another aspect.
- **Render passes:** replay the path headlessly and write three videos: clay, **depth** (the WebGL depth buffer, or Depth Anything on the clay), and **edges**.
- **Video from reference — to verify before any download:** a control-video model that fits the RTX 5070 (12 GB). Candidates: Wan 2.2 *Fun Control* 5B (depth/pose/canny control video + reference image), VACE for Wan, LTX-Video with control LoRAs. Check licence, size and VRAM first, check `toolbox/registry.json` and `D:\Models` for a copy, then ask.
- **Visual anchors:** SDXL img2img/inpaint on the screenshot today; a free image-edit model (e.g. Qwen-Image-Edit, Apache-2.0, needs a quantised build for 12 GB) as an upgrade — verify licence and fit first. Avoid FLUX Kontext *dev* for anything sold: its licence is non-commercial.
- **Cost:** card time only, logged by the card ledger.

### B. Subscription (the plan you already pay for)

- Chandra builds the set, records the take, renders the reference and the anchors locally, then sends **one** finished package to the paid generator (Seedance / Magi through your plan, Higgsfield's MCP, or similar).
- **Guard rails, learned today:** a paid call is an approval-gated tool, every call is logged with its price, a daily budget stops agents, and **no scheduled job ever calls a paid model** — Hermes's cron jobs spent ~$300 of Ollama cloud credit in a day.
- Use it where the local model is not good enough yet (photoreal people, lip-sync), and compare the two on the same reference.

Both paths share steps 1–5; only the generator differs. Build those first.

## 5. Plan, smallest useful piece first

1. **Camera recorder** in `city.js` / `terrain.js`: record, reset pose, re-take, save the path; replay it headlessly; export clay + depth video at 16:9, 9:16, 21:9. *Check:* the replay matches the recorded path frame by frame; the depth video is not flat.
2. **Phone as camera:** the same page on the phone over the tailnet with gyro; walk mode and joystick like the video. *Check:* a hand-held take has measurable jitter and a smooth path; a keyboard take does not.
3. **Characters on set:** place Hunyuan3D or block figures with simple actions (walk, turn, look) and one keyframe, as in the method.
4. **Video from reference:** the free control-video model on fraymus-home under the GPU lock. *Check:* the output's camera motion follows the reference (optical-flow or depth comparison per frame), and the motion score is above the existing minimum.
5. **Visual anchors and character sheets** from set screenshots; style recipes reuse them per series.
6. **Blender path** for interiors: story → bpy script → block scene → same recorder via an exported camera.
7. **Paid generator as an optional last step**, gated as above, side by side with the free result.

Each step ends in a Make job, a shelf item and a test, like every other maker.

## 6. Cautions

- **Copy the method, not the product.** Higgsfield's camera/lens preset names are useful vocabulary (focal length, aperture, lens character) and can live in Chandra's recipes as plain descriptions.
- **Keep the set bare.** His most repeated tip: detail in the block set leaks into the video as texture.
- **Real people need consent.** Looks' consent rule applies to character sheets made from photos.
- **Measure, don't trust the demo.** "Feels more human" is his judgement; a jitter/smoothness measure and a follow-the-reference check say whether ours does it.
- **Open questions for Vaughn:** which plan you already pay for; whether Blender work should run on fraymus-home (where it is installed) or this PC; whether a control-video model download is approved once its licence and size are checked.

## 7. Step 4 candidates, checked 2026-12-04 (nothing downloaded)

fraymus-home: RTX 5070 12 GB, D: 451 GB free, ComfyUI v0.44.0 with **built-in** `Wan22FunControlToVideo`, `WanVaceToVideo` (no custom nodes). Already on disk there: `wan2.2_ti2v_5B_fp16` (motion clips, measured 120 s for 73 frames at 960×544), `umt5_xxl_fp8_e4m3fn_scaled`, `wan2.2_vae`, Depth Anything V2 Small.

| Candidate | Files | Fits 12 GB? | Licence | Control input | Verdict |
|---|---|---|---|---|---|
| **Wan 2.2 Fun Control 5B** | one 10.0 GB file (`wan2.2_fun_control_5B_bf16`, sha prefix `ace4718a`; identical in alibaba-pai and Comfy-Org repos); reuses the text encoder and VAE already there | yes — same size and architecture as the 5B that already runs | **Apache-2.0**, commercial use allowed | depth, canny, pose, MLSD, trajectory as a video + a start image; our depth pass goes in directly, no preprocessor | **recommended** |
| LTX-Video 13B 0.9.8 dev fp8 | already on **this PC** (15.69 GB, HF cache) — no download for the base; depth control needs the separate IC-LoRA and Lightricks' ComfyUI nodes | no: 15.7 GB in fp8 on a 12 GB card means offloading | LTX Open Weights: free below $10 M yearly revenue, paid licence above | depth/pose/canny via IC-LoRA | second choice, only if Wan fails |
| Wan 2.2 Fun Control / VACE 14B | two experts, 14.3–17.4 GB each in fp8 | only as GGUF with offload; community reports say 12 GB is tight to failing | Apache-2.0 | same as 5B, better quality | later, if the 5B is not good enough |
| LTX-2 19B | 20–43 GB | no | LTX-2 community (same $10 M rule) | IC-LoRA union | no |

**Plan for step 4 with the 5B:** download the one file (10.0 GB, hash checked) to `D:\Models\comfyui\diffusion_models` (dated README + index row), add worker kind `control` (start image = first colour frame or a painted anchor; control video = depth pass), hub function and fleet tool `looks.from_take`, all under `gpu.lock`. *Check:* the result's frame-to-frame motion follows the depth video's (per-frame correlation of `bestShift` drift), and the clip is not a still (motion score). Clips are 5 s at most per run (121 frames at 24 fps), so a longer take is cut into pieces whose seams are measured like `looks.extend`.

## 8. Second source: Chase AI, *The Secret Workflow That Makes Claude a 3D Genius* (read 2026-12-04)

15:06 video (16 K views; sponsored by Higgsfield) and its MIT repo **cth9191/blender-to-web** (256 stars, two Claude skills, read
as data in `F:/Claude-Work/blender-to-web-video/repo/`, nothing run). Claude built a 252-part jet engine in Blender with a team
of agents, rendered a 22 s film on rented GPUs, and put the same model live in a Three.js page (1.66 M triangles, 61 fps on an
RTX 5090). Their own numbers: about 7 h unattended for the engine and film, 1,836 credits; a person at ~6 checkpoints.

### The method in six steps
1. **A gallery** of 8 concept images, one idea changed in each; pick the one easiest to build from measurable parts.
2. **Flat views → `parts.json`**: every part's size, position, material, count, in metres; named *stations* along the main axis;
   per-section *envelopes* (a box and radii the section must stay inside) and *interfaces* (where sections meet).
   **Where a picture disagrees with the file, the file wins.**
3. **A team build**: a lead that never models, one builder agent per section writing one bpy file, all in parallel (7 builders,
   59 min). A shared kit (lathe, ring, radial, polar, worn-metal materials) and a one-render-at-a-time lock.
4. **Checks nobody can argue with**: a parts inspector checks the file **by arithmetic before anything is built** (found 14
   real clashes); after the build a script reports anything floating, overlapping or outside its envelope; then **two fresh
   blind judges** see the render beside a professional reference labelled only A/B, with the **pass rule written before round 1**.
   "Nobody marks their own work."
5. **Final frames**: time one frame, know the bill, render (they rented GPUs).
6. **To the web**: measure by section; cut only what cannot be seen (unreachable faces, pieces < 1.5 mm); **bake the real
   materials** per section; vertex AO; meshopt; a manifest the page reads; a **bright studio environment map** (their dark
   hangar map made the metal black); view modes (metal / by section / blueprint), a teardown; **prove it**: original and web
   file side by side, same camera, same light, before a page is built on it.

### Lessons of theirs that apply to Chandra as they are
- **Judges named light, lens and the big moment, never the modelling.** Lowering the camera to just above the wing moved
  scores more than any set change. → Camera height and lens matter more than geometry for our takes too.
- **"Passing checks, wrong picture"**: 28 state checks passed while the page showed black on black. → Chandra's page checks
  prove behaviour (draws, moves, walls stop you); none looks at the picture against a reference.
- **A blind pass is "ready to show the owner", not approval**, and their own final round leaned their way (compressed
  reference vs clean renders). Judges read frames: they cannot judge motion or sound.
- **Every number on a page comes from the manifest** (the page said 588 parts; it was 252). Chandra's machine city already
  works this way.
- **A rules file named CLAUDE.md loads into every agent in the folder, including blind judges.** Relevant if Chandra ever
  spawns judges inside a repo folder.

### Where Chandra stands against it
| Their piece | Chandra today |
|---|---|
| parts file as the one source of truth | the flat kit and world specs are assembled from fixed vocabularies; no parts file for 3-D objects |
| bpy builders on Blender | Blender 5.3 on fraymus-home, unused; 3-D objects come from Hunyuan3D as **one mesh** (no parts, cannot move) |
| checks by arithmetic, then by numbers | the same habit everywhere (checkWorldSpec, film checks, follow score) |
| blind A/B judges with a fixed pass rule | text judges (outcome scorer, Gemini referee); **no visual judge** |
| one-render-at-a-time lock | `gpu.lock` on fraymus-home |
| rented GPU farm | not adopted: paid, and fraymus-home's card is the farm |
| web: baked PBR, studio env map, AO, view modes, teardown | city kit: ambient + one sun term (`city.js` shader), **no shadows, no AO, no reflections**, flat colours; clay and depth exist only as take passes |
| proof: original vs web, same camera | none (and now possible: a take gives the exact camera) |
| film hero that dissolves into live 3D from the same camera | possible here and nowhere else: a take's last pose is known exactly |

### Improvements, ranked by gain for cost
1. **Light the city properly** (`page-kit/city.js`, no download): a sun **shadow map**, **baked ambient occlusion** per vertex
   (wall feet, street canyons), a bright-sky reflection term on glass, a key + rim set by eye. Check: render the same take
   before and after; a blind visual judge prefers the after; frame time on the check browser stays within budget.
   This also feeds the films: the depth pass does not change, but `anchor: 'take'` and the clay pass improve.
2. **Proof by picture for pages**: the page check also renders a fixed camera and compares it with a stored reference image
   (edge correlation, as the anchor probe measured), so "passing checks, wrong picture" is caught by a number.
3. **A blind visual judge** (local vision model, `qwen3-vl` on this PC or a larger one on fraymus-home): pairs labelled A/B,
   pass rule fixed before the first round, used for films from takes, worlds and looks. Limit from their own lesson: frames
   only, no motion or sound.
4. **Film → live dissolve**: a city page (or the shelf viewer) plays the film made from a take, then cross-fades into the live
   city **at the take's last camera pose**, so the viewer can walk on from where the film ends.
5. **Blender by parts** (outline step 6), for props and characters on set: Chandra writes `parts.json` with envelopes and
   interfaces, an arithmetic inspector runs before any build, section builders write bpy files (in sequence on one card, or
   in parallel with the render lock), headless Blender on fraymus-home builds and checks (floating, overlap, envelope),
   exports `.glb` per section. Parts can move (their nozzle has 18 petals on one controller), which Hunyuan3D meshes cannot.
   Largest piece of work here; worth it once characters and props are needed on sets.
6. **View modes on city pages** (clay, depth, by district/kind), the take passes exposed as toggles.

Not adopted: rented GPUs and image credits (paid; no scheduled or agent job may spend), copying their design or reference
images (their own rule too).

## 9. More from Dan Kieft (read 2026-12-04): what else to adopt

Sources: *How To Make Your Own AI Cartoon Show* (182 K views) and its public prompt page (cartoon-show-site.vercel.app,
read in full); the chapter lists of *How I Use Seedance 2.5 & Claude For AI Filmmaking* (87 K) and *Master AI Video
Editing in 25 Minutes* (184 K); his last 15 uploads from the channel feed. His tools are Higgsfield (Nano Banana 2.1,
Seedance 2.5) and Fish Audio, all paid; what follows keeps the method and swaps in what Chandra runs for free.

### His series method, step by step
1. **A master style, written once.** Show Claude ~18 frames from shows you like; it writes one style description, saved
   as a skill every later prompt reads. Two fixed blocks — STYLE (lines, shapes, eyes, hands, fills) and FINISH (TV
   softness, grain, compression) — are pasted **unchanged into every image and video prompt**.
2. **Story by dictation**: premise → story beats → shot list (his: a 36 s sketch in two parts).
3. **A sheet per character**: front, three-quarter, side (and rear for the robot), same background and scale. Outfit
   changes are *edits* of the first sheet, describing only the change.
4. **Location plates**: the empty set, no characters, with a doorway as the scale check, sizes in metres.
5. **Prop sheets**: two views at the sheets' scale; what it contains, and what it does not.
6. **The scene still** = character sheets + plate + prop composed into one picture; it is the video's start frame.
7. **One voice sample per character**, reused for every clip (the sample sets the voice, the script sets the words).
8. **Video**: start frame + sheets + voice samples + a structured prompt, drafted at 480p, checked, then upscaled.
   Part 2 starts from a close-up frame of part 1.

His prompt template (images): header · REFERENCES (each image, its role, **what to ignore** in it) · subject block ·
sheet layout · STYLE · FINISH · EXCLUSIONS. (Video): REFERENCES · CAMERA · ACTION as numbered, timed beats ·
PERFORMANCE rules · DIALOGUE per beat with speaker + voice tag · STYLE · FINISH · MAINTAIN CONSISTENCY per character ·
EXCLUSIONS. A robot speaks with **no mouth movement** ("voice from an internal speaker") — lip-sync avoided by design.

From the filmmaking video's chapters: build the scene in Three.js; don't make detailed 3D blocks; build the foundation
first; **don't generate 30 s shots**; **draft at 480p first**; **remake a scene from a new angle**. From the editing
course: multiple angles, B-roll, motion graphics, VFX, **colour grading**, **sound design**.

### What Chandra already does of it
Draft-then-final (480p-class drafts are the free Wan size), short shots (5 s pieces), a scene built in Three.js with a
recorded camera (takes), one voice per character (VoiceStudio `vaughn-one` / `overlord`), fixed style recipes
(`looks/recipes.js`), cast forged from descriptions, start frames from a scene (Wan i2v), music (ACE-Step).

### Adopt next, ranked by gain for cost
1. **A series bible** (`series.json` per show): master STYLE and FINISH blocks, the cast with a sheet each, the plates,
   the props, the voices. Every maker that paints or films for that show reads it and pastes the blocks unchanged — the
   single biggest consistency gain in his method, and nothing in Chandra holds a show's look across jobs today.
2. **Character sheets and location plates as made things**: `looks.sheet` (front / three-quarter / side on one plain
   background, fixed seed and scale, from words or a photo with consent) and `looks.plate` (an empty set); stored on the
   shelf as kinds, and used as **references** for film-from-take and motion. *Check:* the same character's face crop
   across sheet views and across shots stays alike (an image-similarity number), and a plate has no people (the U²-Net
   matte finds no subject).
3. **The structured video prompt**: build Wan prompts from REFERENCES / CAMERA / ACTION beats with seconds /
   PERFORMANCE / STYLE / FINISH / EXCLUSIONS instead of one sentence, including "what to ignore" for each reference.
4. **Colour grade and sound design as finishing steps** for every film: one grade (a LUT from the series bible) applied
   to all pieces so joins match; room tone, effects under the dialogue, a loudness target (flat films already meet
   −14 LUFS; Wan clips have no sound at all today).
5. **A remake from a new angle**: the same take re-filmed with the camera moved (the city is real 3-D, so this is a
   second take, not a second generation guess) — his tip 5, which Chandra can do better than he can.
6. **Speaking characters without lip-sync**: masks, helmets, robots and narrators by default; real lip-sync stays out of
   scope until a free model is measured.

Not adopted: paid generators and image credits (the paid-model rule), and copying his show, characters or prompts.

### The library (built the same day, Vaughn: "export, download and a complete artifact library")
Everything Chandra makes is now listed, downloadable and exportable: see CLAUDE.md "Artifact library".

## 10. Four more Dan Kieft videos, read in full (transcripts, 2026-12-04)

| Video | Length · views | What it is |
|---|---|---|
| *I Made A GTA 6 Trailer with Seedance 2.5 + Claude* | 16:11 · 92 K | a trailer with himself as the lead: music first, style trained from real trailers, video character sheets, location and prop sheets, a structured prompt skill, draft → revise → upscale, edit on the beat. Pinned cost: **10–12 K credits ≈ $500–600** for one trailer |
| *Suno v6 + Seedance 2.5 is NUTS at Making AI Music Videos* | 23:36 · 239 K | a K-pop video: beat first, characters as actors with a backstory (face → outfit → sheet), two ways to build sets, a camera-angle and movement vocabulary, a 15-angle insert sequence, lip-sync on isolated vocal stems |
| *Master AI Video Editing in 25 Minutes* | 26:38 · 184 K | an agent driving Premiere / Resolve: trim dead air from a transcript, editor notes as markers, generated B-cam and C-cam angles, B-roll at chosen lines, motion graphics, frame-marked VFX, a LUT grade, a generated sound-effects track laid back on the clean video |
| *Create Cinematic AI Ads with Seedance 2.5* | 16:55 · 223 K | ads: concept first, a scroll-stopper in the first 5 s, comedy and trends, a lookbook turned into one style block, product sheets with label close-ups as the authority for text, timed prompts, an "ad multiplier" that swaps the product or the actor in a proven ad |

### The method underneath all four (his own words, paraphrased)
- **Do the thinking first; the generator is the expensive step.** "Lock in" style, characters, places and props before
  any video is made; most of the spend in a trailer is video generation.
- **Music decides the film**: theme, style, how many scenes, what the intro is. He makes the song first.
- **Teach the model a style once, then reuse it**: reference trailers (or a lookbook of stills) analysed into
  categories — scene types, camera language, lighting, colours, rendering, atmosphere, pacing — and saved as a template
  every later prompt carries. His old work drifted between four colour styles inside one video; this is the fix.
- **Assets in layers**: a face, then an outfit from references, then a sheet from the face close-up *and* the full body
  (the close-up carries the face, the full body the clothes); **video character sheets** that also carry the voice,
  the walk and the attitude; location sheets; prop/product sheets with front, back, side, close-ups and size.
- **Text in a picture needs its own authority**: a close-up image of the label, named in the prompt as the source of
  the exact wording, type and layout. Works on close shots, still fails from far away.
- **One structured prompt shape** (a skill): goal · character references · shots · visual style · camera and
  performance · audio · exclusions · maintain consistency; actions on a timeline; VFX events at marked **frame numbers**.
- **Camera vocabulary**: angles — low, high, Dutch (rolled horizon), ground level, overhead, over-the-shoulder, side
  profile; moves — zoom out, crash zoom, handheld, tracking, orbit. Mix angles between cuts but keep **a visual anchor**
  where the eye rests, or the cut reads as noise. A "15 hard-cut angles in 15 seconds" prompt is a quick way to harvest
  shots, then the editor picks.
- **Draft cheap, read critically, then pay for quality**: he lists what he dislikes in the draft (opening shot, a prop,
  dialogue, a zoom), feeds that back, regenerates, then upscales.
- **Editing is where it stops looking like AI**: cut on the beat, a little blur and depth, camera shake and speed
  ramps added in post, a colour grade, and **sound design** ("sound design is what sells your videos").
- **Lip-sync**: give the audio as an MP4 with a black picture; use the isolated lead-vocal stem so mouths do not follow
  ad-libs; put the stems back together in the edit.
- **Reuse what works**: the ad multiplier swaps the product, flavour or actor in an ad that already performs.
- **The human checks every prompt before money is spent**; agents that click through an editor are slow (14 min for a
  trim) and run up costs.

### Mapped onto Chandra — what exists, what to build
| His step | Chandra today | Build |
|---|---|---|
| Music first, scenes from the song | ACE-Step songs with measured tempo and length (`music.js`); flat films cut to narration | **beat and section times** from the song (onsets, downbeats, loud/quiet sections) → a shot plan whose cuts land on beats; the editor cuts there |
| Style trained from references | style recipes written by hand (`looks/recipes.js`) | **a style block from references**: frames from clips or stills Vaughn gives → a local vision model describes lighting, colour, lens, rendering, pacing in fixed categories → a block stored in the **series bible** (§9 item 1) and pasted into every prompt |
| Character, location, prop sheets; product sheets with label close-ups | forged sprites, flat cast, Hunyuan3D models | `looks.sheet` (face → outfit → sheet from two references), `looks.plate`, `looks.product` (views + label close-up kept as the text authority); all shelf kinds, all references for films |
| Video character sheets with voice | VoiceStudio voices per character | a cast entry = sheet + voice sample + a short "how they move" clip (a Wan motion clip of the sheet) |
| Structured prompt, frame-marked events | one-sentence prompts | the prompt shape as a function every film maker calls; events at frame numbers from the take's timeline (a take already knows its frames) |
| Camera vocabulary, Dutch angle, 15-angle inserts | takes record yaw/pitch only; one camera per take | **roll in takes** (Dutch angle), named angle presets for takes, and **B-cam / C-cam from one take**: the same instant re-rendered from offset cameras — real geometry, so it is exact where his are guessed |
| Visual anchor across cuts | — | a check: the salient centre (U²-Net matte or brightest region) moves little across a cut |
| Draft → critique → final | Wan at one size and 20 steps | a draft mode (fewer steps, smaller size, measured card seconds) and a final mode for the chosen one; the critique step is a person or the blind visual judge (§8 item 3) |
| Edit on the beat, shake, ramps, grade | concat and cross-fades (`crossfadeJoin`), loudness for flat films | **an edit step**: cuts snapped to beats, ffmpeg camera shake and speed ramps, a **LUT grade** per series (ffmpeg `lut3d`), the same grade on every piece so joins match |
| Sound design | 10 synthesised effects (`flat/audio.js`), ACE music | an SFX bed timed to on-screen events (car passes, doors, steps from the take's traffic and the edit's cuts), music under dialogue with ducking, a loudness target for every film |
| Transcript-driven rough cut | STT (faster-whisper on fraymus-home) | for footage people upload: transcript → drop silences and retakes → an EDL / FCPXML timeline and markers for B-roll, so a person finishes it in Resolve or Premiere |
| Lip-sync on stems | none; stems not produced | out of scope until a free lip-sync model is measured; separating stems needs a model download (ask first) |
| Ad multiplier | `from_take` with an anchor; looks restyle | "multiply": re-film a kept take or film with another product sheet, cast member or style block, same camera and timing |
| Inspiration library | Outlier Board with watched channels, world pollers | a **lookbook** kind in the library: saved stills and clips with a note, the source for style blocks |

### Order to build (gain for cost)
1. **Series bible + style block from references** — the foundation the rest read from.
2. **Camera vocabulary in takes** (roll, angle presets) and **B-cam / C-cam renders of one take** — cheap, and better
   than his because Chandra's set is real 3-D.
3. **Music-first plan + edit on the beat + LUT grade + SFX bed** — the "stops looking like AI" step, all ffmpeg and
   local audio, no download.
4. **Sheets** (character from two references, plate, product with label authority) as shelf kinds and film references.
5. **Draft / final modes** with card seconds measured, and the blind visual judge as the critique.
6. **Rough cut for uploaded footage** (transcript → timeline file), for Vaughn's own recordings.

Not adopted: paid generators, image credits and the MCP-driven paid editors; copying his trailers, ads, characters or
prompts; franchise look-alikes (the GTA trailer is a fan piece — Chandra's recipes already refuse franchise names).

## 11. Avatars: Vaughn's, Chandra's, and people for the worlds (planned 2026-12-04, to build once the app is settled)

Source: Dan Kieft, *My AI Avatar Clone is So Realistic It Replaced Me* (18:01, 233 K views, transcript read in full).

### His method
- **Reference = one good selfie**, plus a full-length photo for the outfit. A selfie beat a character sheet for realism:
  sheets come out smoother and lose skin detail (pores, freckles, bags under the eyes). Without an outfit photo the
  clothes drift between shots (black trousers became beige).
- **Voice**: best is his own recording (≤ 13 s as the reference); else a cloned voice (a 2-minute sample).
- **What sells it**: skin detail, natural dialogue with **micro-pauses**, looking away while thinking, hand gestures —
  the old avatar tools failed on exactly those.
- **Timeline prompt**: format and length (one continuous 9–13 s shot) · subject = image 1 · wardrobe and environment
  "exact as image 1" · style anchor (podcast studio, handheld vlog…) · shot · delivery (conversational, mid-tempo,
  micro-pauses, lip-sync driven, mic sound) · logic rules (no cuts, no zooms) · negative (no music, no captions) ·
  actions on a timeline (0–9 s: points right on "this", turns back to the lens).
- Draft at 720p, final at 1080p. Clips stop at ~13 s; longer means stitching. His Uniqlo-style ad: ~500 credits (~$25).
- Uses he shows: talking heads, vlogs, ads, podcasts, and wholly invented "people" running social accounts.

### What Chandra already has
- **Vaughn's voice is already cloned**: VoiceStudio `vaughn-one` (and `overlord`), local, used by films and the narrator.
- Consent rule for real faces (looks: `realFace` needs `consent: true`), Hunyuan3D 3-D figures from one picture,
  turntables, Wan 2.2 image-to-video and control-video on fraymus-home, the series bible for a fixed look.
- **Missing: speech-driven video (lip-sync).** Wan 5B animates a face but does not move the mouth to an audio track.

### The plan
1. **Avatar bible** — a `person` entry beside a series: reference selfie(s) + an outfit photo, the voice id, a few
   lines on how they talk and move (pauses, looks away, gestures), and **a consent record** (who, when, for what).
   Vaughn's first, from his own photos; never anyone else's face without theirs.
2. **Talking-head maker** — script → `vaughn-one` speech → speech-driven video from the selfie, built with his
   timeline-prompt shape. Needs one free lip-sync model; **candidates to check (licence, size, fit on the 12 GB card)
   before any download**: Wan 2.2 S2V 14B (speech-to-video, Comfy-Org repack exists, fp8 16.4 GB — over the card, would
   need offloading or a GGUF), LatentSync (dubs a mouth onto existing video), MuseTalk, and LivePortrait (head and face
   motion from a driving clip, no audio). *Check:* a lip-sync measure (mouth opening against the speech envelope over
   time) and the existing motion score.
3. **Chandra's own avatar** — an *original* face (painted with a series look, not a real person) with `overlord` or a
   new VoiceStudio voice; first use: the narrator speaking on the stream overlay as a face, not only a voice.
4. **People in the worlds — two different problems:**
   - **In films** (take → Wan): the model already paints the take's block people as people. To make them *specific*,
     recurring characters: put a named marker in the take where a character stands, give the film their sheet as the
     reference, and measure that the same face holds across pieces. This is the realistic route and it fits what is built.
   - **In the live walkable city**: video avatars cannot walk around a real-time WebGL street. Real-looking people
     there need either rigged 3-D models (Hunyuan3D meshes are unrigged statues; free rigging is Blender's Rigify —
     the "Blender by parts" step) or **impostors**: each person pre-rendered walking from 8 directions as a sprite
     sheet, drawn as camera-facing cards in `city.js`. Impostors look right at street distance, cost almost nothing per
     frame, and fit how the city already draws 360 people. Up close they read as flat; that is the honest limit.

### Rules that come with it
- A real person's face and voice only with that person's consent, recorded with the avatar; Vaughn's own first.
- Invented people stay invented: no passing an avatar off as a real person, and anything published is marked as AI-made.
  His examples of fake "influencer" accounts are not a pattern Chandra follows.
- Free local models only; a lip-sync model is a download, so it waits for Vaughn's yes after the licence and fit check.

## 12. Three more Dan Kieft videos (transcripts read 2026-12-04): what is new beyond §9–11

| Video | Length · views | New here |
|---|---|---|
| *Seedance 2.0 + Suno V5.5 = INCREDIBLE AI Music Videos* (Apr 2026) | 18:15 · 225 K | lyrics from a concept + structure + BPM; "exclude styles" as the song's negative prompt; a character *trained* from 33–57 pictures beats a sheet; character swap that keeps a pose; a **lip-sync repair pass** on the vocal-only stem; many dance takes, the on-beat ones picked in the edit |
| *The ONLY way To Create Realistic AI Avatars that look & Sound like You* (Mar 2026) | 19:50 · 198 K | a **20-pose "virtual photo shoot"** prompt set to make a training set from one photo; **start + end frame** video between two stills (the second made by changing the camera angle of the first with an image edit, pose kept); multi-shot in one generation; **green-screen trick**: put the avatar on pure green, animate, key it out, put any video behind |
| *New Method To Create AI Influencer UGC Ads* (Mar 2026) | 12:07 · 93 K | a **questionnaire** that turns a character idea into a detailed prompt (gender, age, ethnicity, hair, marks, scene, clothes, accessories, product); **voice consistency in post**: describe the voice in every prompt, clean the speech (denoise), convert it to one fixed voice, add ambience; natural motion from a concrete camera + subject + action description (out of the car, the chauffeur shuts the door, walks, winks) |

### Mapped onto Chandra
| His step | Chandra today | Build |
|---|---|---|
| Voice consistency by converting every clip to one voice | **already solved by design**: Chandra never uses a video model's voice; every line is spoken by a fixed VoiceStudio voice (`vaughn-one`, `overlord`) and laid on the picture | an **ambience bed** under every clip (room tone, street, rain) from the series or the take's weather — his last step, and the one Chandra lacks |
| Character from a questionnaire | flat cast and forged sprites from a short description | the **person / cast entry** of the series bible asks the same questions (age, build, face, hair, marks, clothes, accessories, voice, how they move) and writes the sheet prompt from the answers |
| 20-pose virtual photo shoot → a trained character | Hunyuan3D from one picture; no training | step 1: the same **multi-view set** made from one reference (a sheet is its first page) and kept as the character's references; step 2 (later, a download): train a small **SDXL character LoRA** on fraymus-home from that set — his finding is that training beats a sheet for likeness |
| Start + end frame between two stills | Wan i2v from one start frame | ComfyUI on fraymus-home already has **`WanFirstLastFrameToVideo`** (seen in its nodes): a `firstlast` worker kind — both stills painted (or the second made from the first with an angle change), the model fills the motion between. Gives control over where a shot *ends*, which a start frame alone does not |
| Character swap keeping a pose | layers (cut-outs), Fun Control (depth) | a pose-keeping swap = Fun Control with the **pose** or depth of the source shot and the new character as reference; the take route already does this for camera and layout |
| Green screen and composite | U²-Net matte (`looks.layers`), plates | a **composite** step: avatar or character clip keyed (painted on green → ffmpeg `colorkey`, or the U²-Net matte per frame) over any plate, take or film; this is also how avatars enter a filmed city street |
| Lip-sync repair on the vocal stem | no lip-sync, no stems | waits on the lip-sync model check (§11); separating stems also needs a model (ask first) |
| Many takes, keep the on-beat ones | one seed per job; scores per result | a **best-of-N** mode: N seeds of one shot, ranked by the measured scores Chandra already has (follow, motion, style match, and beat alignment once §10's beat times exist), with card seconds shown before it runs |
| "Exclude styles" for songs | ACE-Step tags only | an `avoid` list in the music plan checked against the song's own tags (ACE has no negative prompt, so this is a writer rule, not a model input) |

### What this changes in the build order
The next phase (sheets in the bible) now has a clear shape: a **cast entry from a questionnaire → a multi-view reference set
from one picture → the set used as references by every maker**, plus a `firstlast` worker kind for shots that must end
somewhere specific. A trained character LoRA, lip-sync and stems stay behind the "check licence and size, then ask"
rule.

## 13. Nine more Dan Kieft videos (transcripts read 2026-12-05): what is new beyond §9–12

Transcripts: `F:/Claude-Work/yt-transcripts/2026-12-05/` (titles in `titles.txt`). Every tool he uses is paid and
online (Higgsfield, OpenArt, Arcads, Kling, Veo 3, Sora 2, ElevenLabs, n8n + Blotato); what carries over is the
method, mapped below onto what Chandra already runs on its own machines.

| Video | New here |
|---|---|
| *How to Build a Realistic AI Influencer* (IN7bo1_ZPDg) | prompt order (angle → who → pose + place → outfit → skin detail → background detail → **what must not be in frame** → style); the **BOPA** checklist for consistency: Backgrounds, Outfits, Poses, Angles; **many variants in ONE image** (a 3×3 grid of backgrounds, a 2×2 grid of poses) so light and identity match, then upscale the one you want; outfit edits that say "keep the exact same person, face, skin, pose, framing; change only the outfit"; angles stated in **degrees** ("45° to the left"), not "side view"; **a flat, empty reference background confuses later angle changes** (floor painted the wall's colour); motion control from a reference video of a real person |
| *AI Videos of Yourself with AI VFX* (5pPRDSkssqA) | **edit one frame, carry it through the clip**: film yourself → screenshot → edit the still (pen → candle, fridge → mini fridge, add two characters on the couch) → video-to-video with the edited still as reference; time-lapse = the same shot re-done per season/time of day and cut together; start + end frame transitions for product shots; to sell a composite: rotoscoped cut-outs scaled by keyframes, **added contact shadows, motion blur, slight camera shake** |
| *AI Lyric Video From Suno Songs* (4He-MET8fik) | one scene per lyric line; **storyboard stills first** (cheap, one minute) to check and fix each scene — wrong lyric, wrong look — **before** any video is made; per-line image prompts written from one style image so every line looks alike; then animate all, then a timeline edit |
| *AI UGC Ads That Look Real* (YbztbmMtDZM) | **emotion tags in the script** (happy, curious, laughing) change the delivery; a frame from the talking-head take becomes a B-roll still (product put in her hand), animated and **cut in between the talking head**, captions over all; a product reference = **front + side combined in one picture**; a model that cannot take a real-looking person as a start frame still animates the product alone; "replace actor": your own performance drives the character |
| *AI Agent Makes YouTube Shorts* (flATQz5klNs) | an agent that researches → **asks you to confirm the script** → gathers real sources (**news articles shown on screen with the quoted line highlighted**) → offers **three hooks** (text match cut, object reveal, slide cut) → edits with captions; matches the hook's energy to the topic |
| *AI Influencer Automation in n8n* (R9c_JQrEtu8) | **batch first**: one character in several places, scripts written in a batch; a folder watcher picks up each finished video, writes the caption and hashtags from its transcript, schedules one post a day; the loop keeps going as new videos land |
| *Viral AI Videos Using Veo 3* (ngwrLk9WmBc) | repeatable formats (CCTV animals, food creatures, cats being "baked", ASMR cutting glass fruit, unboxings, Bigfoot vlogs); **structured (JSON) prompts**; **hex codes for colours** and **one distinctive signature detail** (pink nail polish, an emerald knife handle) so every video of a channel matches; dialogue fitted to the clip (~8 s a line); reword when a model refuses |
| *AI Sound Effects* (qyeEb_4jI5s) | sound design in four moves: an **impact hit with reverb** on the title card, an **ambience bed** for the scene, a **sharp hit on the reveal** (jump scare), an eerie drone under the next beat; each sound has a set duration, several are generated and the best kept; the same picture with and without it shows the difference |
| *Animated Stories with Lip Sync* (X2JDKlhhPtU) | the script gives, per shot, an image prompt, a motion prompt and one line; **each character speaks in a separate shot**, so lip-sync only ever moves one mouth; still → motion → voice → lip-sync → join |

### Mapped onto Chandra
| His step | Chandra today | Build |
|---|---|---|
| Many variants in one image (grid), then pick | cast views painted one at a time, or turned by Wan — the 2026-12-05 run showed both failing: six identical frames, and a navy coat painted olive | **a turnaround sheet painted as one picture** (front, ¾ left, side, ¾ right, back on one plain-but-lit backdrop; identity holds within one image far better than across seeds), cut into panels; each panel **checked by the local vision model against the cast description** (colours, items that should not be there) before it is kept; angles asked in degrees |
| A flat reference background confuses later angles | cast entries ask for a plain background | the sheet's backdrop is a lit studio floor and wall, not a flat colour; locations stay their own cast kind |
| Edit one frame, carry it through the clip | Fun Control (depth of a take) + optional reference; SDXL inpaint worker; U²-Net matte | **`looks.edit_clip`**: a person's own clip → one frame edited (inpaint, or a whole-frame repaint) → the clip's depth drives Wan Fun Control with the edited frame as reference → measured with followScore; a real face needs consent |
| Storyboard stills before video | Make writes and renders in one go; Looks jobs are one shot | a **storyboard stage** for any multi-shot film: every shot's still first (seconds each), shown for approval or a per-shot redo, only then motion — the card time goes where the picture is already right |
| Lyric video, one scene per line | ACE-Step songs, and Whisper already hears every line with its time (`heard.json`) | **lyric video**: song → heard lines with times → one shot per line (storyboard first) → motion → captions on the heard times; no timing is guessed |
| Sound design: hit, ambience, reveal, drone | `flat/audio.js` synthesises ten effects; nothing places ambience or hits | a **sound pass** for every film: a reverb hit on the title card, an ambience bed chosen from the scene (weather, place, mood), a hit on reveals/cuts marked by the shot plan, voice ducked over the bed; procedural first (noise + filters + convolution reverb), ACE-Step instrumental for longer drones |
| Real sources shown on screen, quoted line highlighted | explainers ground on Wikipedia / NOMAD and say so in the lineage | **citation shots**: the headless browser opens the source page, highlights the sentence the narration quotes, and that screenshot is a shot — grounding the viewer can see |
| Confirm the script, choose one of three hooks | the writer's script goes straight to render | a confirm step for explainers (the approval card already exists) and **three opening variants** written and offered |
| Emotion tags in the script | VoiceStudio speaks plain lines | check whether VoiceStudio takes an emotion or style; if not, a writer rule that marks the delivery and a pause/pace change Chandra can do itself |
| Product front + side in one picture | cast `product` kind | the product sheet is a front + side turnaround from the same one-picture method |
| Signature detail + hex codes | series palette (measured hexes) | a **signature** field in the series bible (one detail every shot carries), pasted with STYLE |
| Each character speaks in a separate shot | cartoon/comic writers allow two speakers in one shot | a writer rule for any look that will be lip-synced |
| Folder → caption → scheduled posting | distribution tools exist; nothing posts by itself | a **posting queue**: a finished film gets a caption and tags from its own narration; posting stays behind a person's approval, and every post says it is AI-made |

### Cautions (in addition to §6)
- **Presenting AI people as real.** Three of these videos sell AI "influencers" that viewers take for real people and
  have them endorse real brands. Chandra labels its output as AI-made, and a cast member is never a real person's
  likeness without that person's consent (the cast entry already refuses it).
- **Franchise characters and real brands** (Mickey Mouse, the xenomorph, Dior, Prime, AirPods) are in the examples;
  Chandra's recipes already rewrite franchise names, and real brand logos stay out of generated ads.
- **Posting is outward-facing**: the queue drafts and schedules; a person approves each post.

### What this changes in the build order
1. **Fix the cast views with a one-picture turnaround sheet + a vision check** — the direct answer to the failed run.
2. Then the approved character LoRA, trained on views that passed the check.
3. Storyboard stage + the sound pass — both make every later film better without a download.
4. `looks.edit_clip` (frame edit carried through a person's own clip) — all parts are already installed.
5. Lyric videos and citation shots; the posting queue last, behind approval.

### 13b. One more: *NEW AI Music Generator BEATS SUNO AI? ElevenLabs Music* (j7_ibwqKKao, read 2026-12-05)
New beyond §10 and §12 (stems, exclude styles):
- **The song as sections you edit one at a time**: verse, pre-chorus, chorus, bridge are separate blocks; one block's
  lyrics or style can be changed and **only that block regenerated**; a block can be **stretched or shortened** by
  dragging it (with too few lyrics for the new length it drags — the words must fit the time).
- A **global style with include and exclude lists**, plus a style per section ("fast-paced" on verse 1 only).
- **Short looping beds**: a 15 s channel intro with no vocals, a tutorial background, a perfume-ad bed — music made to
  sit *under* a voice, not to be the song.

Mapped onto Chandra (ACE-Step 1.5 on fraymus-home, `music.js`):
| His step | Chandra today | Build |
|---|---|---|
| Regenerate one section | a song is one generation; the plan already has `[verse]`/`[chorus]` lyrics, a planned BPM and a **measured** tempo | **section edit**: regenerate one section as its own clip with the song's tags, BPM, key and seed, cut both at whole bars of the measured tempo, cross-fade on the downbeat; the whole song re-checked (length, tempo, words heard). First check whether ComfyUI's ACE 1.5 nodes expose ACE's own repaint/extend tasks — if they do, use those instead of stitching |
| Stretch a section | `checkSongPlan` sizes lyrics to the length | stretching a section asks the writer for lines to fill it (the same lines-per-second rule), never pads with silence |
| Include / exclude styles | tags only; ACE has no negative prompt | `avoid` checked against the tags (already planned in §12) |
| Looping beds under a voice | instrumentals, mastered to −14 LUFS as songs | **beds**: instrumental cut to whole bars at the measured tempo with the end cross-faded into the start so it loops without a seam; mixed under narration with ducking — the music layer of the §13 sound pass, and a channel intro jingle with the narrator's line on top |

## 14. Brahma Evo (Buildonaut, *This AI Can Rewrite Its Own Code, Evolve and even control your device*, cmxuv5JuvlA) — 2026-12-05

Read from the video's own description and disclaimer only: the transcript and caption services refused this PC
after the morning's fetches, and that block was not worked around. Brahma Evo is a personal assistant (Android APK +
Windows app) on paid model APIs. Its own disclaimer: "self-improvement" means **generating and modifying project or
skill code, not retraining the model**, and "website recreation" does **not** reach a site's source or backend.

| Brahma Evo feature | Chandra today | Missing → add |
|---|---|---|
| Generates new skills, modifies its own project code | **Skill Forge** (a verifier-passed program → a sandboxed tool, measured per call, retired on failure) and the **self-modification kernel** (tested branches, a person merges) — stronger: nothing it writes is used unproven | **a skill on request**: "make me a tool that does X" from chat is two hops today (verifier loop, then crystallize); one tool that runs both and reports the tool or the failure |
| Self-healing, error recovery | sweepers, self-audit, narration guard, tool deadlines, pool failover | a **retry-with-diagnosis** step inside a run: a tool error the agent can fix (wrong argument, missing field) is retried once with the error shown, before the run gives up |
| PC control, browser automation | browser tools (public pages only); the Windows UIA desktop tools exist but are bound to the durable agent, **not the fleet** | the home agent cannot touch the desktop: expose a small set (screenshot, list windows, click/type in a named window) to the fleet **behind approval** |
| Screen intelligence, file handling | OCR, qwen3-vl reading, attachments of every kind | a **screen read** tool (capture → OCR + vision) for "what's on my screen" |
| Android phone control | none | ADB over the tailnet from fraymus-home or this PC (free, no app to sideload): screenshot, tap, type, open app — **every action behind approval**, a phone only after its owner enables USB debugging |
| Website reverse engineering / rebuilding | REA (facts, claims, executed checks), `hermes.scrape`, `hermes.har_to_client`, the page builder | **rebuild a page from a URL as a local study copy**: screenshot + DOM → the page builder writes a self-contained page → the browser check plus a picture-similarity score against the screenshot; for study and for sites the person owns, never published as the original |
| Persistent memory, task planning | hybrid memory search, facts, goals, the goal executor | — |
| Arduino and sensor workflows | the Pi mesh (fmp1), the firmware skill, nothing that talks to a serial port | **serial device tools** (list ports, read lines, send a command) on a machine with the board attached; sending is behind approval |
| Many AI models | the model pool across four machines, all local | — (Chandra never calls a paid model) |

### Also found the same day: a camera take was not usable from chat
Vaughn recorded a take in Union Square ("Save take" → a `chandra-take` .json), attached it and asked for a video. The
agent read it as "a complex data structure" and summarised the numbers: nothing told it what a take is, and the two
steps (render the take's passes, then repaint them) were routes no agent was given. **Fixed**: an attached take is
described to the agent as a camera path with the tool that films it, and **`world.film_take`** renders the take in
its world, trims the still seconds at either end, and repaints it with Wan Fun Control in one call
(`server/media/take-film.js`, `POST /api/worlds/takes/film`).
