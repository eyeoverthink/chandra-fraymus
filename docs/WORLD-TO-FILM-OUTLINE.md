# World → film: using Chandra's 3D worlds as the set for well-designed video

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
