# Model Forge: auditable, stackable specialist models (design)

Date: 2026-12-07. Status: approved by Vaughn 2026-12-07. Author: Claude, from a conversation with Vaughn.
Research notes: `F:\Claude-Work\model-forge\needle3-verification-2026-12-07.md`.

## Intent and why

Vaughn, in his words: *"I can keep a master copy of an auditable model; on git and gdrive, we can stack; and build;
create ones, like an ECS, entity component system, specialized."* The inspiration is Cactus Compute's Needle 3, where
one set of weights holds 19 deployable depths. Training is to be based on his FRAYNIX-DREAMER 120B
(`eyeoverthink/fraynix-dreamer-120b`, private).

Why now: today's five-client gauntlet showed that the local 14B model fails real coding work. On the app builder's
hidden acceptance tests, qwen3:14b scored 0 of 3. Scaffolding has stopped helping. Chandra needs specialist models that
are proven better on tests they never saw.

## Decided by Vaughn (2026-12-07)

- **The first specialist is coding:** a model that beats qwen3:14b at the app builder's real work.
- **Approach A:** a master, with skill adapters stacked on it as components. A depth ladder is one more component kind,
  added later.
- **Training is based on FRAYNIX-DREAMER 120B.**
- **"120B teaches the 20B":**
  - gpt-oss-120b, the Dreamer's base, is the **master and teacher**.
  - Specialists are **gpt-oss-20b** entities trained on solutions the 120B wrote and local tests passed.
  - Fine-tuning the 120B itself is not part of this design.
- **Teacher hosts.** Teacher generation may run in three places:
  - this PC overnight (about 65 of 96 GB);
  - a Colab session;
  - a GPU rented briefly on Hostinger.

  Vaughn wants to see **how long each step takes, one at a time**. Every run records its wall time and tokens per host.
- **Stacking for intelligence.** In Vaughn's words: *"if its done correctly, ECS, you can stack them for intelligence.
  neuro-processing style."* Done correctly, entities themselves stack: an entity can be a chain of other entities,
  each a stage, like layers in a network. Phase 6 below.
- **Claude writes the hidden suite.**
- **The private repo `eyeoverthink/chandra-models` may be created.**
- **Drive sync uses rclone.**

## What was checked before designing

**Needle 3** (Cactus's model card, release page and their "Intelligence Ladders" post of 2026-09-17):
- **Confirmed:** Apache-2.0; released September 2026; one set of weights holds 19 depths, from 2 to 20 layers.
- **Corrected:** it is a 121M-parameter tool-calling / extraction / embedding model, not a general "automation" model.
- **The ladder is trained in:** first and last blocks are always kept, skipped blocks act as identity, and all depths
  share one head. 80% of steps train the full model; 20% sample a depth, which learns with KL from the full model. The
  nearest published work is LayerSkip, MatFormer and MRL.
- **What follows:** a ladder cannot be added to an existing model with a LoRA, and on a 12 GB card its payoff is speed,
  not coding skill. So it is the last phase here.

**FRAYNIX-DREAMER 120B:**
- It is a **persona**: Modelfile, system prompt, phi sampling, daemon, portal and signed dream files.
- The repo's Modelfile says `FROM gpt-oss:120b-cloud`, which is OpenAI's gpt-oss-120b (117B MoE, 5.1B active, Apache-2.0).
- **The weights are also local** (found 2026-12-07, after Vaughn pointed to them). They sit on this PC in the F: Ollama
  store `F:LocalDiskCUserseyeka.ollamamodels`, as blob
  `sha256-6be6d66a3f546d8c19b130dc41dc24b2fc159f84ffbc76a0ee0676205083cf5a` (65,369,799,840 bytes, dated 2026-10-23).
- This PC has 96 GB RAM and an RTX 3070 (8 GB). The Dreamer review recorded about 25 tokens/s on CPU.
- The same store also holds `qwen3-coder:30b`.

**fraymus-home** (checked 2026-12-07):
- Hardware: 62 GB RAM and an RTX 5070 with 12 GB.
- Already installed: `gpt-oss:20b` (13 GB), `qwen3:30b-a3b`, `qwen3:32b` and `qwen3:14b`.
- gpt-oss-120b (about 65 GB at MXFP4) cannot run there at a usable speed.
- gpt-oss-20b shares the 120B's tokenizer, Harmony format and licence, which makes it a clean student.

## Words used here (the ECS)

| Term | Meaning |
|---|---|
| **Master** | The model a lineage starts from, pinned and never edited. A new base is a new master. **Teacher master:** gpt-oss-120b, run **locally** from the F: store on this PC, and pinned by its weight blob's sha256 (`6be6d66a…`, which is also the blob's file name). Every record it produces also carries the hash of the Modelfile used. **Student master:** gpt-oss-20b, pinned by the sha256s of the Hugging Face files that training uses on Colab. The file served on fraymus-home is a different file (an Ollama MXFP4 GGUF, or a re-quantized export), so it is recorded as a **derived serving file**: its own sha256 plus the step that made it from the training files. |
| **Component** | One trained, separately stored piece that attaches to a student master and names the exact master it was trained on. Kinds: `adapter` (LoRA for one skill), `prompt` (system prompt plus Harmony tool template), `sampler` (decoding settings), `merge` (a recorded merge of adapters) and later `ladder` (a depth map for self-speculative decoding). |
| **Entity** | A recipe: one student master plus an ordered list of components plus how they combine (loaded together, or merged into one file). It is the thing Chandra calls, served on fraymus-home under its own Ollama name, e.g. `chandra-coder:20b-a1`. |
| **Stack** | Building an entity from components. If the runtime cannot load several adapters at once, they are merged, and the merge is its own component with its inputs' hashes. |
| **Lineage** | The signed chain from teacher master → practice records → dataset → adapter → entity → evaluation → adoption. |
| **Adopted** | An entity that beat the current default on the hidden suite in a paired run without lowering the capability gauge. Only adopted entities are offered to the model pool by default. |

## Goals

1. **G1: a hidden coding suite big enough to decide anything.**
   - Grow the app builder's 6 hidden specs (`F:\Claude-Work\chandra-gauntlet\r4-app\bench`) to at least 40. Cover Node
     backends, data handling, auth, and fix-a-bug tasks.
   - Each spec uses Node built-ins only and has a hidden acceptance test plus a reference solution that passes it.
   - The suite is sealed: its Merkle root is signed and recorded before any training run.
   - It **never leaves the house**: never sent to Ollama's cloud or any other outside service, and never to Colab. With the teacher local, nothing in the pipeline needs the cloud.
2. **G2: a base bake-off first, with no downloads.**
   - Run the sealed suite paired against qwen3:14b, using only models already on fraymus-home: qwen3:14b,
     gpt-oss:20b, qwen3:30b-a3b, plus qwen3-coder:30b copied from this PC.
   - This sets the bar each entity must clear. It also says whether gpt-oss:20b alone already beats the 14B.
3. **G3: a coding entity that moves the number.**
   - A gpt-oss-20b adapter trained only on teacher solutions that passed practice acceptance tests.
   - Adopted only if a paired run on the hidden suite beats the current default (sign-flip p < 0.05) and the capability
     gauge on fixed seeds does not fall.
4. **G4: every step is auditable.**
   - Signed SVA-ER/1 receipts, chained in the existing receipt chain, cover: teacher generation, dataset export,
     training run, import, merge, evaluation and adoption.
   - Each receipt's deliverable hash is the artifact's sha256 or Merkle root.
   - Anyone with the public key can check an entity's lineage offline from its manifest.
5. **G5: the master copy, kept in two places.** Manifests and receipts live in git. Weight files live on Drive and on
   fraymus-home. A verify script proves that git, Drive and fraymus-home agree by hash.

## Non-goals

- Fine-tuning gpt-oss-120b (Vaughn's choice).
  - Training it would need an 80 GB GPU.
  - A trained 120B *could* now run on this PC's 96 GB at CPU speed, so it stays a possible later step.
- Training any model from scratch.
- A depth ladder in the first build; see phase 5.
- Changing the Dreamer repo, its persona, the Cast, `server/skins/`, `server/viral/`, or Ollama's settings on
  fraymus-home.

## Anti-goals (a failure even if it runs)

- **A win measured on anything trained on.**
  - Hidden specs never enter a training set or a teacher prompt.
  - The exporter refuses any record that overlaps a hidden item: an 8-gram overlap of 0.5 or more with the hidden spec,
  **its acceptance test or its reference solution**, checked over both the text and the JS token stream.
- **A suite that changes after training.** A seal mismatch voids the evaluation.
- **The hidden suite reaching any outside service.**
- **Vaughn's IP in a public place.** `eyeoverthink/chandra-fraymus` is public. Manifests, receipts, specs, training data
  and weights never go there; only the forge's code does.
- **Results that cannot be proven.** If it has no receipt, it was not done.
- **Teacher drift going unnoticed.** Teacher records come only from the pinned local blob. If the blob or the Modelfile
  hash ever differs from the master's, generation refuses to run. The cloud tag is never used for teaching.
- **Training the student on the teacher's persona instead of the task.** Teacher generations use the app builder's own
  prompts. The Dreamer persona contributes only its sampling settings, recorded in the `sampler` component.

## Approaches considered

- **A. Master + skill adapters (chosen).** Cheapest, and reuses:
  - the Colab rail (`scripts/colab/*`);
  - `measure-adapter`'s paired sign-flip test;
  - the receipt chain;
  - the Cast's entity/component/log tables.
- **Within A, how the 120B fits:**
  - **Chosen: 120B teaches the 20B.** It uses Vaughn's model as the source of skill and gives entities that fit the 5070.
  - **Not chosen: fine-tune the 120B itself.** It needs an 80 GB GPU. A trained 120B would run only on this PC, at CPU speed.
- **B. Ladder first (continued training with Needle's depth loss).** Many A100 hours, a risk of losing quality, and no
  coding gain on its own. Kept as phase 5.
- **C. Distill from a third-party frontier model.** Specs leave the machine, and provider terms may forbid it. Replaced
  by distilling inside Vaughn's own Apache-2.0 model family.

## The design

### Where things live

- **Forge code (public repo, new folder `server/forge/`, built in a worktree).**
  - It has **its own tables**, `forge_entities` / `forge_components` / `forge_log`, the same shape as the Cast's.
    - It does not share the Cast's tables. As of 2026-12-07, at least nine Cast callers list `entities` without a
      `kind` filter (for example `cast/service.js`, `self-design.js`, `merge.js`, and `GET /api/cast` when no kind is
      given). Model rows there would leak into the Cast panels, its name-collision checks and its build queue.
  - The forge's own component list (`master, adapter, prompt, sampler, merge, ladder, stage, eval`) is validated in
    `server/forge/store.js`.
  - New tables: `forge_masters`, `forge_runs`, `forge_evals`.
- **Private git repo (proposed `eyeoverthink/chandra-models`).**
  - One folder per master and per entity: `MANIFEST.json` (`forge-entity/1`), the receipts it cites, eval reports, and
    the suite's seal (not the tests).
  - No weights; manifests point to them by sha256.
- **Hidden suite:** `F:\Claude-Work\model-forge\hidden\` (outside both repos), with an encrypted copy on Drive. Only its
  seal goes into git.
- **Practice specs and teacher records:** `F:\Claude-Work\model-forge\practice\`, mirrored to Drive.
- **Weights:**
  - Drive `Chandra Models/` is the master copy.
  - fraymus-home `D:\Models\forge\<entity>\` is the working copy, following that machine's layout rule (a dated README
    plus an index row).
  - Ollama's own store and settings stay untouched: `ollama create` from a Modelfile, as `import-adapter.mjs` does now.

### `forge-entity/1` manifest

```json
{ "format": "forge-entity/1", "name": "chandra-coder:20b-a1",
  "teacher": { "model": "gpt-oss:120b", "blobSha256": "6be6d66a…", "host": "this PC, F: store", "modelfileSha256": "...", "reasoningEffort": "...", "temperature": 0.6, "toolSchemaSha256": "...", "license": "Apache-2.0" },
  "master": { "model": "gpt-oss:20b", "files": [{"name": "...", "sha256": "..."}], "license": "Apache-2.0", "source": "..." },
  "components": [{ "kind": "adapter", "skill": "node-backend", "sha256": "...", "trainedOn": "<student master id>",
                   "data": { "merkleRoot": "...", "records": 412, "teacherDigests": ["..."], "receipt": "<id>" },
                   "train": { "notebook": "<sha256>", "config": {...}, "receipt": "<id>" } }],
  "combine": "merged | stacked", "ollamaName": "...",
  "evals": [{ "suite": "<seal root>", "pairedWith": "qwen3:14b", "wins": 0, "losses": 0, "p": 1, "gauge": {...}, "receipt": "<id>" }],
  "status": "candidate | adopted | retired" }
```

The manifest's own hash is the adoption receipt's deliverable.

### The pipeline (each step mints a receipt)

0. **Serving spike (first, throwaway).**
   - Train a tiny LoRA (a few steps) on gpt-oss-20b in Colab and export it.
   - Prove it can be served on fraymus-home and answer with the adapter's effect visible. Try three ways, in order:
     Ollama ADAPTER on the stock model; a merged and re-quantized GGUF in Ollama; then llama.cpp `llama-server` with
     the LoRA.
   - Whichever works first fixes the shape of steps 4–5.
   - If none works on the 12 GB card at a usable speed, stop and bring that back to Vaughn before writing anything
     else.
1. **Seal the suite** (`scripts/forge/seal-suite.mjs`). Hash every hidden spec, acceptance test and reference solution
   → Merkle root → signed receipt → root committed to the private repo.
2. **Bake off** (`scripts/forge/bakeoff.mjs`, a wrapper over `scripts/app-bench.mjs`). qwen3:14b, gpt-oss:20b and
   qwen3:30b-a3b each run the sealed suite on fraymus-home under the GPU lock (`D:\Models\fraymus\gpu.lock`). Pass
   counts are paired against qwen3:14b. The best becomes the default to beat.
3. **Teacher generation** (`server/forge/practice.js`).
   - Practice specs form a separate pool, written the same way as hidden ones (spec + acceptance test + reference
     solution).
   - The 120B, through the app builder on the model pool, attempts each practice spec several times.
   - An attempt that passes the practice acceptance test becomes a training record: the full trajectory of plan, files,
     test output and fix.
   - Today's distill rules apply (no secrets, no narrated tool calls), plus the hidden-overlap refusal.
   - Each record notes the teacher's blob hash and Modelfile hash.
   - The teacher runs on this PC's F:-store Ollama, on CPU, overnight.
   - At about 25 tokens/s, an app-build attempt of about 20k tokens takes about 15 minutes, so roughly 50–100 attempts
     a night.
4. **Train** (`scripts/colab/forge-adapter.ipynb`, generated like the existing notebooks).
   - Unsloth LoRA on gpt-oss-20b in Harmony format, one adapter per skill.
   - Writes the adapter (safetensors plus GGUF-LoRA), its sha256 and the config.
   - Vaughn runs it on Colab; it holds no keys. The Colab copy of the 20B is pulled from Hugging Face, so the notebook
     records and checks its hashes.
5. **Import and stack** (`scripts/forge/import-entity.mjs`, grown from `import-adapter.mjs`).
   - **Adapters stay separate PEFT files.** Each one is a component with its own hash.
   - **The composed stack is merged on Colab.**
     - Unsloth QLoRA → merge with `save_method="mxfp4"` → llama.cpp `convert_hf_to_gguf.py`.
     - Not Q4_K_M: a re-quantized 20B is about 15.8 GB and spills over the 5070's 12 GB, while stock MXFP4 is about
       13 GB.
     - Before hashing, run a 3-prompt diff of the PEFT model against the GGUF. A mismatch stops the import.
   - **One merged GGUF is imported** to `D:\Models\forge\`, with its hash checked on arrival.
     - Ollama's `ADAPTER` line may not be usable: an outside audit reports that newer Ollama rejects it and dropped
       safetensors conversion. fraymus-home runs **0.40.19**, and the serving spike checks this.
     - `llama-server --lora` is the fallback.
   - **The Modelfile clones TEMPLATE, PARAMETER and stop lines from `ollama show gpt-oss:20b --modelfile`**, with
     only FROM changed, as `import-adapter.mjs` already does for qwen.
     - That keeps the Harmony template that loops `.Messages` over the analysis/commentary/final channels, and keeps
       stop `<|return|>`.
     - A fine-tuned gpt-oss with the wrong template breaks from turn 2 on.
   - **Training records are Harmony-formatted.** Plan 2's practice export writes each teacher trajectory as Harmony
     messages with the same channels.
6. **Evaluate** (`scripts/forge/evaluate.mjs`).
   - Check the seal, then run the paired hidden-suite run against the current default, then the capability gauge on
     fixed seeds.
   - Adopt only by G3's rule. The verdict goes into the manifest and a receipt.
7. **Publish the master copy** (`scripts/forge/sync.mjs`): commit the manifest and receipts to the private repo, upload
   the weights to Drive with rclone, then verify that git, Drive and fraymus-home agree.
8. **Offer to the pool.** An adopted entity becomes an opt-in `MODEL_HOSTS` model on fraymus-home. The app builder uses
   it by default only once Vaughn switches it.

### Fleet and UI

- A fleet tool `model_forge` (`status | bakeoff | evaluate | verify`). Teacher generation and training go through
  Vaughn as approvals.
- `GET /api/forge/entities` and `/api/forge/entities/:id` (manifest + receipt verification).
- A read-only "Models" panel showing each entity's lineage.

### Timing (every run, from the first)

Every receipt for teacher generation, training, import or evaluation carries:
- `host` (this-pc / colab-<gpu> / hostinger-<gpu> / fraymus-home);
- the hardware;
- wall seconds;
- tokens in and out;
- tokens per second.

The forge's status view lists them per step and host. Vaughn can then see, one step at a time, what an attempt, a
training run and an evaluation cost on each host, and choose the host by measurement.

Teacher generation on Colab or a rented GPU is **practice only**:
- The script uploads the 120B's weights there, or pulls the same gpt-oss-120b from Hugging Face. That is a download to
  the remote machine, approved per session.
- The script checks that the remote weights hash to the master before generating.
- The hidden suite never goes there.

### Phase 5 (later): ladder component

Serving it needs llama.cpp with layer skipping, because Ollama cannot do self-speculative early exit. In Cactus's
experiments, layer-drop added late hurt full-depth loss, so the gate below stays as written.


Applied to an adopted 20B entity:
- Continue-train with Needle's schedule: 80% of steps on the full model, 20% on a sampled depth in bisection keep-order,
  with KL from the full model.
- The result is a `ladder` component, whose only goal is speed through self-speculative decoding.
- It ships only if tokens per second rise and the hidden-suite pass rate does not drop.

### Phase 6 (later): stacked entities, "neuro-processing style"

Once at least two single-skill entities are adopted, an entity may be a **chain**:
- Its components include `stage` entries, each naming another adopted entity and its role (for example plan → code →
  test-writer → fix). Each stage hands the next a typed message, like the Dreamer's logic-chain ring.
- A chain is an entity like any other: one manifest, one lineage (the union of its stages'), evaluated on the same
  sealed suite.
- It is adopted only if it beats both the best single entity and the default.

A chain earns its place by the number, not by its shape.

## Constraints

- Inference runs on fraymus-home's 12 GB 5070: an entity must fit with the app builder's context.
  - gpt-oss:20b is 13 GB in Ollama today, so a little of it spills to system RAM. That speed is measured in the bake-off.
- Training runs on Vaughn's Colab Pro+, which he runs himself. The result comes home with its hash.
- Downloads need Vaughn's approval. The bake-off needs none.
- The live server runs from the shared checkout: forge code is built in a worktree and merged under the restart rule.
- Receipts use the existing `data/keys` signer through `server/fleet/receipts.js`.

## Left to the builder

Starting values, suggested by the outside audit: LoRA r = 16 (32 for multi-file skills), alpha = 2r, dropout 0, lr
1e-4 cosine, adamw_8bit, 1–2 epochs, with 10–15% refusal trajectories. Teacher sampling pass@4 at T = 0.6, keeping the
1–2 shortest passing trajectories per spec. They are tuned by measurement.


- LoRA rank, steps and learning rate.
- Attempts per practice spec.
- The n-gram overlap method.
- The seal's Merkle layout.
- The panel's look.
- Merged versus loaded-together stacks, decided by what Ollama on fraymus-home supports for gpt-oss adapters (check
  first).

## Settled after the builder check (Claude's calls)

- **Receipts.**
  - All forge receipts are minted by the **live server**, through `POST /api/forge/receipts` (admin scope). The server
    then stays the only writer of the chain and its head anchor.
  - Scripts that run in a scratch data dir (app-bench) send their result there and never mint locally.
  - Each receipt is also written as a standalone JSON next to the manifest in the private repo, so lineage can be
    checked offline with only the public key.
- **Evaluation budget.**
  - **Bake-off:** one run per spec per model at the production `num_ctx`, a 20-minute cap per spec, overnight under the
    GPU lock. It sets the bar; it does not adopt anything.
  - **Adoption evaluations** (candidate vs. default): **3 seeds per spec** (T = 0.6). The test is a paired permutation
    test on per-spec pass counts (0–3), at p < 0.05.
    - Why: with 1 seed per spec, an exact sign test on 9 wins and 2 losses gives p ≈ 0.065. Forty single runs rarely
      decide anything.
    - Cost: about 3× the GPU time. A rented GPU can carry it when needed.
  - If the test does not reach p < 0.05, the verdict is **inconclusive** and the entity stays a candidate. That is a
    valid outcome, not a failure.
- **Encrypted hidden-suite copy.** AES-256-GCM with a key held under `data/keys` (DPAPI, like the receipt key). Vaughn
  gets a printed recovery copy of the key; it never goes into git or Drive.
- **Serving.** A re-quantized or llama.cpp-served student is acceptable if the spike requires it, recorded as a derived
  serving file (see Master).

## Calls Claude made (check while reading)

- The forge has its own entity tables, shaped like the Cast's. This reverses an earlier call, after the outside audit's
  warning was checked against the Cast code.
- Adoption is decided with 3 seeds per spec and a paired permutation test, not a single run.
- A private repo for manifests, because the code repo is public.
- At least 40 hidden specs, and p < 0.05 to adopt.
- The hidden suite never goes to any cloud.
- The teacher is the local blob, pinned by its sha256. The cloud tag is never used.
- `qwen3-coder:30b` is added to the bake-off by copying it over the LAN from this PC's F: store to fraymus-home. That is
  a local copy, not an internet download.
- The bake-off includes qwen3:30b-a3b because it is already installed.

## Questions only Vaughn can answer

All answered on 2026-12-07; the answers are in "Decided by Vaughn". One thing is left for Vaughn at build time: a
one-time `rclone config` Drive login, which he does himself. The forge never sees the token.
