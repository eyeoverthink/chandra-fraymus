# Model Forge, plan 1 of 3: foundations (store, timed receipts, sealed suite, bake-off, serving spike)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the parts of the forge that need no training:
- a model-entity store with per-host timing;
- signed, chained forge receipts minted only by the live server;
- a sealed hidden coding suite of at least 40 specs;
- a paired bake-off of the models already installed (qwen3:14b, gpt-oss:20b, qwen3:30b-a3b, qwen3-coder:30b);
- the throwaway serving spike that settles how a trained gpt-oss-20b gets served.

**Architecture:**
- New folder `server/forge/` with its own tables: `forge_entities` / `forge_components` / `forge_log` (shaped like
  the Cast's, but not shared with it, because Cast code lists `entities` without a kind filter) plus `forge_runs`.
- Receipts go through `appendChainedReceipt` in `server/fleet/receipts.js`, behind an admin-scoped
  `POST /api/forge/receipts`. Scripts post to the live server and never mint locally.
- The seal and the bake-off are scripts over pure modules. The bake-off wraps `scripts/app-bench.mjs`.

**Tech stack:**
- Node 20+ ESM; `node:test`; better-sqlite3 (`server/db.js`).
- `@eyeoverthink/sva-gate/receipt` (`mintSvaEr1`).
- `signFlipP` from `server/intelligence/memory-rank.js`.
- A Python notebook generator (as `scripts/colab/make-notebook.mjs`) for the spike.

**Spec:** `docs/superpowers/specs/2026-12-07-model-forge-design.md`. Read it first.

**Later plans (not this one):**
- **Plan 2:** practice pool + teacher generation on this-pc / colab / hostinger, with timing.
- **Plan 3:** training notebook, import/stack, evaluate/adopt, rclone + private-repo sync, the `model_forge`
  bakeoff/evaluate actions, the Models panel.
- **Later:** phases 5 and 6.

## Global Constraints

- **Work in a git worktree.** The main checkout is shared with the live server. Merge to master only with a clean tree,
  and restart under the restart rule (health must hold 60–120 s after boot). Never touch `server/skins/`,
  `server/viral/`, `server/cast/` (read-only reuse), or the Dreamer repo.
- **`eyeoverthink/chandra-fraymus` is PUBLIC.** No hidden specs, practice specs, seals, manifests, receipts or weights
  are committed to it. Those live in:
  - `F:\Claude-Work\model-forge\hidden\` (suite);
  - `F:\Claude-Work\model-forge\chandra-models\` (clone of the private repo `eyeoverthink/chandra-models`).
- **The hidden suite never leaves the house:** not to any cloud, and not to Colab.
- **No internet model downloads** in this plan. `qwen3-coder:30b` reaches fraymus-home by a LAN copy from this PC's F:
  store. The spike's Colab session pulls `openai/gpt-oss-20b` from Hugging Face, which Vaughn runs and has approved
  (2026-12-07, "lets try a session, through collab").
- **Adoption threshold:** sign-flip p < 0.05 with more wins than losses. Otherwise `inconclusive` (a valid verdict) or
  `worse`.
- **Bake-off budget:** one run per spec per model, at most **20 minutes** per spec (`--minutes 20`), under the GPU lock
  `D:\Models\fraymus\gpu.lock` on fraymus-home.
- **Every receipt** carries `timing: { host, hardware, wallSeconds, tokensIn, tokensOut, tokensPerSecond }`.
  - `host` is one of: `this-pc`, `fraymus-home`, `colab-<gpu>`, `hostinger-<gpu>`.
  - `<gpu>` matches `[a-z0-9-]{1,24}`.
- **Hidden suite minimum:** 40 specs, each `specs/<name>.json` + `acceptance/<name>.test.mjs` + `reference/<name>/`,
  where the reference passes its acceptance test.
- **Test runs:** `node scripts/run-tests.mjs <files>`, which gives each test process a scratch `CHANDRA_DATA_DIR`.

## Review Focus

1. **A seal over a suite with Windows line endings vs LF copies.** The same content must seal the same everywhere. Hash
   raw bytes, never re-encoded text, and test that a CRLF change *does* change the root. Owned by Task 4.
2. **An app-bench run that dies half-way** (host down, exit code 3). The bake-off must record the model as `incomplete`
   and pair only specs both models finished, never count missing rows as losses. Owned by Task 5.
3. **A forge receipt posted with no admin token from a browser page or a run-scoped PAT.** It must be refused (403),
   like the other admin writes. Owned by Task 3.
4. **Timing with zero or missing tokens.** `tokensPerSecond` must be `null`, not `Infinity` or `NaN`, and the receipt
   must still mint. Owned by Task 2.
5. **Two specs with the same name in different folders, or a stray file in `hidden/`.** Every file under the suite root
   is a leaf, so an extra file changes the root and `checkSeal` names it as `added`. Owned by Task 4.

---

### Task 1: Forge store (own entity tables) plus run timing

**Files:**
- Create: `server/forge/store.js`
- Test: `test/forge-store.test.js`

**Interfaces:**
- Consumes: `db` from `server/db.js`. Copy the table shapes of `server/cast/store.js:11-22` into new tables
  `forge_entities(id PK, name, status, created_at, updated_at)`, `forge_components(entity_id, name, data, version,
  updated_at, PK(entity_id,name))` and `forge_log(id AUTOINCREMENT, entity_id, component, action, detail, at)`. Never write
  the Cast's tables.
- Produces:
  - `FORGE_COMPONENTS = ['master','adapter','prompt','sampler','merge','ladder','stage','eval']`
  - `FORGE_STATUSES = ['candidate','adopted','retired']`
  - `createModelEntity({ name: string }) -> { id, name, status:'candidate' }`. The id is `model--<slug(name)>`, with
    `-2`, `-3` suffixes on a clash.
  - `setForgeComponent(entityId, name, data: object) -> { version: number }`. Upserts and bumps the version, and appends
    a `forge_log` row with `action: 'component.set'`.
  - `getModelEntity(id) -> { id, name, status, components: { [name]: { data, version } } } | null`
  - `listModelEntities({ status? }) -> Array`
  - `setModelStatus(id, status)`, validated against `FORGE_STATUSES`.
  - `recordRun({ step, host, hardware, wallSeconds, tokensIn, tokensOut, entityId?, receiptId?, detail? }) -> id`.
    `step` is one of `seal|bakeoff|teacher|train|import|evaluate|spike`.
  - `listRuns({ step?, host?, limit=50 }) -> Array`
  - `timingSummary() -> Array<{ step, host, runs, meanWallSeconds, meanTokensPerSecond }>`
- New table `forge_runs(id TEXT PK, step, host, hardware, wall_seconds REAL, tokens_in INTEGER, tokens_out INTEGER,
  tokens_per_second REAL, entity_id, receipt_id, detail TEXT, at INTEGER)`.

- [ ] **Step 1: Write the failing tests** in `test/forge-store.test.js`:
  - `model entities never appear in the Cast`: `createModelEntity({name:'Chandra Coder'})` returns id
    `model--chandra-coder`, and `listModelEntities()` has it. The Cast's `listEntities()` (no filter) imported from
    `server/cast/store.js` does not.
  - `forge components are validated and versioned`: `setForgeComponent(id,'adapter',{sha256:'a'})` gives version 1 and
    then 2. `setForgeComponent(id,'look',{})` throws `/unknown forge component/`.
  - `status is validated`: `setModelStatus(id,'adopted')` works, and `'great'` throws.
  - `timing summary groups by step and host`: record two `bakeoff`/`fraymus-home` runs (wall 600 and 1200, tokens out
    6000 and 6000) and one `teacher`/`this-pc` run. The summary has `meanWallSeconds 900` for bakeoff/fraymus-home and
    one row for teacher/this-pc.
  - `host is validated`: `recordRun({step:'teacher',host:'colab-a100-80g',…})` works. `host:'my laptop'` throws
    `/host/`.
- [ ] **Step 2: Run, expect FAIL** (`Cannot find module`): `node scripts/run-tests.mjs test/forge-store.test.js`
- [ ] **Step 3: Implement `server/forge/store.js`** with the interfaces above. `tokens_per_second` = `tokensOut /
  wallSeconds` when both are > 0, else `null`. Host regex:
  `^(this-pc|fraymus-home|colab-[a-z0-9-]{1,24}|hostinger-[a-z0-9-]{1,24})$`.
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(forge): model entity store and run timing`.

### Task 2: Forge receipts (signed, chained, with timing)

**Files:**
- Create: `server/forge/receipts.js`
- Test: `test/forge-receipts.test.js`

**Interfaces:**
- Consumes:
  - `appendChainedReceipt(row, mint)`, `signingKey()`, `getReceipt(id)`, `verifyReceipt(receipt, deliverable)`,
    `verifyChain()` from `server/fleet/receipts.js`;
  - `mintSvaEr1` from `@eyeoverthink/sva-gate/receipt`;
  - `recordRun` from Task 1.
- Produces:
  - `mintForgeReceipt({ step, subject, artifactSha256, timing, detail = {} }) -> { id, runId }`. It inserts a
    `tool_receipts` row with `kind: 'forge'`, `runId: 'forge_' + step + '_' + <8 hex>`, `decision: step`, and
    `missionId: 'forge_' + step + '_' + subject`. `rSan` is
    `{ step, subject, artifactSha256, timing: <normalized>, detail, chain }`. The same call writes a `recordRun` row
    with the receipt id.
  - `normalizeTiming(t) -> { host, hardware, wallSeconds, tokensIn, tokensOut, tokensPerSecond }`. Throws on a bad host
    or a non-finite / negative wallSeconds. `tokensPerSecond` is null when tokens or time are 0 or missing.
  - `exportForgeReceipt(id, dir) -> path`. Writes `<dir>/<id>.json` holding
    `{ receipt, deliverable, publicKeyHex, howToVerify }`, the shape `GET /api/receipts/:id` already uses.

- [ ] **Step 1: Write the failing tests:**
  - `a forge receipt verifies and joins the chain`: mint with
    `step:'seal', subject:'hidden-v1', artifactSha256:'ab'.repeat(32), timing:{host:'this-pc',hardware:'cpu',wallSeconds:2,tokensIn:0,tokensOut:0}`.
    Then `verifyReceipt(getReceipt(id).receipt, getReceipt(id).deliverable).ok === true`, `verifyChain().ok === true`,
    and the row's `kind === 'forge'`.
  - `timing lands in the receipt and in forge_runs`: `JSON.parse(getReceipt(id).deliverable).timing.host === 'this-pc'`
    and `listRuns({step:'seal'})[0].receiptId === id`.
  - `zero tokens give null tokens per second` (Review Focus 4).
  - `bad host or wall time is refused before anything is written`: the `tool_receipts` count is unchanged after a throw.
  - `exported receipt holds the public key`: the file exists, and its `publicKeyHex` equals `signingKey().publicKeyHex`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement** with the interfaces above. Write `exportForgeReceipt`'s test output under the test's scratch
  dir.
- [ ] **Step 4: Run, expect PASS.** Also run `node scripts/run-tests.mjs test/tool-receipts.test.js test/redteam-r4-receipts.test.js` to show the existing
  chain tests still pass.
- [ ] **Step 5: Commit** `feat(forge): signed chained forge receipts with per-host timing`.

### Task 3: Forge routes, admin scope, runtime wiring, status tool

**Files:**
- Create: `server/forge/routes.js`
- Modify: `server/runtime.js` (install next to `installCastRoutes(app)` at `:547`); `server/mcp/auth.js` (add to
  `ADMIN_API_ROUTES`); `server/app.js` (register `createForgeTools()` beside `createCastTools`)
- Test: `test/forge-routes.test.js`

**Interfaces:**
- Consumes: Tasks 1–2.
- Produces:
  - `installForgeRoutes(app)`:
    - `POST /api/forge/receipts`. Body:
      `{ step, subject, artifactSha256 (64 hex), timing, detail?, entityId? }` → `201 { id, runId }`. A malformed body
      gets `400 { error }`.
    - `GET /api/forge/runs?step=&host=`
    - `GET /api/forge/timing` → `{ summary: timingSummary() }`
    - `GET /api/forge/entities`
    - `GET /api/forge/entities/:id` → entity + `receipts: [{ id, check }]` for each receipt id named in its `eval` and
      `adapter` components.
  - `auth.js` gets `/^\/api\/forge\/receipts\/?$/i` in `ADMIN_API_ROUTES`, with a comment.
  - `createForgeTools() -> [{ name:'model_forge', group:'skill', risk:'safe', … }]`. Actions:
    - `status`: entities by status, plus the newest 5 runs;
    - `timing`: the timing summary;
    - `verify`: verifies a given receipt id, or every forge receipt in the chain.

    Bakeoff/evaluate actions come in plan 3.

- [ ] **Step 1: Write the failing tests.** Build an app with `express.json()`, the scoped-auth middleware as `app.js`
  uses it, and `installForgeRoutes`. Follow the pattern of `test/api-scope.test.js`.
  - `requiredScope says admin for forge receipts`: `requiredScopeFor('POST','/api/forge/receipts') === 'admin'` and
    `'GET' → 'read'`. Use the exported scope function in `auth.js:268-273`.
  - `a run-scoped token cannot mint a forge receipt` (Review Focus 3) → 403.
  - `admin mints, then timing shows it` → 201, then `/api/forge/timing` has the row.
  - `bad artifact hash is 400`: `artifactSha256: 'xyz'`.
  - `model_forge verify reports a tampered receipt`: edit one stored receipt's text in the scratch DB → `ok: false`.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement**, and wire it into `runtime.js` and `app.js`.
- [ ] **Step 4: Run, expect PASS.** Also run `node scripts/run-tests.mjs test/api-scope.test.js test/redteam-r3-scope.test.js`.
- [ ] **Step 5: Commit** `feat(forge): admin-only receipt route, timing and entity routes, model_forge status tool`.

### Task 4: Sealing the hidden suite

**Files:**
- Create: `server/forge/seal.js`, `scripts/forge/seal-suite.mjs`, `scripts/forge/forge-client.mjs`
- Test: `test/forge-seal.test.js`

**Interfaces:**
- Produces:
  - `sealSuite(rootDir) -> { root: hex, leaves: Array<{ path, sha256, bytes }>, count: { specs, acceptance, reference } }`
    - Leaves are **every regular file** under `rootDir`. `path` is relative with `/` separators, sorted by byte order.
    - `sha256` is over the raw bytes.
    - Leaf hash = `sha256(0x00 ‖ utf8(path) ‖ 0x00 ‖ fileSha256Bytes)`.
    - Node = `sha256(0x01 ‖ left ‖ right)`. An odd node is promoted unchanged (RFC 6962 style). An empty suite throws.
  - `checkSeal(rootDir, sealJson) -> { ok, changed:[path], added:[path], removed:[path] }`
  - `suiteShape(rootDir) -> { names:[...], problems:[string] }`. Every `specs/<n>.json` needs
    `acceptance/<n>.test.mjs` and `reference/<n>/`, and vice versa. A spec JSON must parse (BOM allowed) with a string
    `spec`.
  - `forge-client.mjs`: `postForgeReceipt(body) -> {id}`. It POSTs to `${CHANDRA_SERVER||'http://127.0.0.1:8787'}/api/forge/receipts`
    with header `X-Chandra-Operator` read from `data/keys/operator-secret.txt` of the **live checkout**
    (`CHANDRA_LIVE_ROOT`, default `F:/Fraymus-Skill-Lab/chandra-fraymus`). On a non-2xx it throws with the body.
  - `seal-suite.mjs --root <hidden> --out <chandra-models>/suite/seal.json`:
    - refuses if `suiteShape` has problems, or if there are fewer than 40 specs (`--allow-small` for tests only);
    - writes `seal.json` = `{ format:'forge-seal/1', root, count, leaves:[{path,sha256}], sealedAt }`;
    - posts a receipt with `step:'seal', subject:'hidden-suite', artifactSha256: root`, timing host `this-pc`;
    - writes the exported receipt next to `seal.json`.

- [ ] **Step 1: Write the failing tests** (fixture suites built in the test's scratch dir):
  - `same bytes, same root; one byte changes it`.
  - `CRLF versus LF is a change` (Review Focus 1).
  - `an added stray file shows as added` (Review Focus 5). `checkSeal` gives `ok:false, added:['notes.txt']`.
  - `shape problems name the missing partner`: a spec without an acceptance test → a problem string containing its
    name.
  - `leaf order does not depend on directory listing order`: create the files in reverse order → same root.
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement `seal.js` and the two scripts.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(forge): hidden-suite seal (forge-seal/1) and seal script`.

### Task 5: Paired bake-off

**Files:**
- Create: `server/forge/paired.js`, `scripts/forge/bakeoff.mjs`
- Test: `test/forge-paired.test.js`

**Interfaces:**
- Consumes:
  - `signFlipP(a, b)` from `server/intelligence/memory-rank.js`;
  - `checkSeal` (Task 4);
  - `postForgeReceipt` (Task 4);
  - the app-bench output `runs/<stamp>-<model>/results.json` = `{ results: [{ name, pass, seconds, tokensIn, tokensOut, status, error }] }`.
- Produces:
  - `pairedVerdict(baseRows, candRows) -> { n, wins, losses, ties, p, verdict: 'better'|'worse'|'inconclusive', unpaired:[name] }`
    - Rows pair by `name`. A row's score is `pass ? 1 : 0`, or, when a spec has several seeds (rows sharing a name with
      a `seed` field), the number of passing seeds. p is a paired sign-flip permutation (`signFlipP`) on per-spec
      score differences. One function serves the single-seed bake-off and plan 3's 3-seed adoption runs.
    - A spec missing from either side, or with `status === 'error'` on either side, goes to `unpaired` and is not
      scored (Review Focus 2).
    - `better` means `p < 0.05 && wins > losses`; `worse` means `p < 0.05 && losses > wins`; anything else is
      `inconclusive`.
  - `bakeoff.mjs`:
    - Arguments: `--hidden <dir> --seal <seal.json> --models qwen3:14b,gpt-oss:20b,qwen3:30b-a3b,qwen3-coder:30b --base qwen3:14b`.
    - It first runs `checkSeal` and exits 4 with the diff if the seal does not match.
    - Then it runs `node scripts/app-bench.mjs --root <hidden> --model <m> --minutes 20` once per model, in sequence, with the
      production `num_ctx` (read from the pool host config; record it in the receipt detail).
    - A model whose bench exits non-zero is marked `incomplete`.
    - For each candidate it computes `pairedVerdict` against the base, then posts one receipt per model:
      - `step:'bakeoff'`, `subject:<model>`;
      - `artifactSha256` = sha256 of that model's `results.json` bytes;
      - `timing`: host `fraymus-home`, hardware `rtx5070-12g`, wallSeconds = the sum of `seconds`, tokens = sums;
      - `detail` = `{ sealRoot, verdict, wins, losses, p, passed, of }`.
    - It writes `F:\Claude-Work\model-forge\bakeoff\<stamp>\report.md`, with one table row per model: passed/of,
      verdict vs base, p, mean minutes per spec, tokens/s.
    - The hidden dir must already be `--root`-compatible with app-bench (`specs/`, `acceptance/`). `reference/` is
      ignored by app-bench.

- [ ] **Step 1: Write the failing tests:**
  - `six wins, zero losses is better`, with p < 0.05 (check `signFlipP` on 6 discordant pairs; if it is not below 0.05,
    the test asserts `inconclusive`, and the plan's threshold note stands).
  - `one win, one loss is inconclusive`.
  - `a spec the candidate never finished is unpaired, not a loss` (Review Focus 2).
  - `all ties give p 1 and inconclusive`.
  - `seeded rows score by passing seeds`: 3 specs × 3 seeds, base 0/3 on each and candidate 3/3 on each → wins 3,
    scores compared as counts.
  - `nine wins two losses is not yet better`: 11 discordant single-seed pairs, 9–2 → `inconclusive` (the reason the
    spec moved adoption to 3 seeds).
- [ ] **Step 2: Run, expect FAIL.**
- [ ] **Step 3: Implement `paired.js` and `bakeoff.mjs`.**
- [ ] **Step 4: Run, expect PASS.**
- [ ] **Step 5: Commit** `feat(forge): paired verdicts and the base bake-off script`.

### Task 6: Grow and seal the hidden suite (content, outside the repo)

**Files (none in the public repo except the checker):**
- Create: `scripts/forge/check-suite.mjs`. It runs every `reference/<n>/` against `acceptance/<n>.test.mjs` with
  app-bench's own acceptance runner rules: Node permission model, project + acceptance folder read-only, no child
  processes. It prints `n/N references pass` and exits non-zero on any failure. Reuse `acceptance(name, projectDir)` (`scripts/app-bench.mjs:47`, not exported today; export it, guarding the script body so importing it runs nothing)
  `scripts/app-bench.mjs`, and keep app-bench's behaviour unchanged.
- Content: `F:\Claude-Work\model-forge\hidden\{specs,acceptance,reference}\`.

- [ ] **Step 1:** Copy the gauntlet's 6 specs, acceptance tests and references from
  `F:\Claude-Work\chandra-gauntlet\r4-app\bench\`, including `acceptance/_lib.mjs`.
- [ ] **Step 2:** Write at least 34 new specs in the same style.
  - Node built-ins only; `createApp()` from `src/app.js`; in-memory data. Each spec states its full contract in
    numbered rules.
  - Spread them over Node HTTP backends (12), data parsing / transformation (8), auth / permissions (6),
    fix-a-bug-in-given-code (8): for these the spec ships a buggy `src/` in `reference/<n>/start/`, and the acceptance
    test checks the fix.
  - Take scenario ideas from real failure stories, e.g. a fix loop that never ends, or an error cascade when step 1
    returns nothing.
  - Never base a spec on a practice spec. The practice pool does not exist yet, and plan 2 checks overlap against this
    suite.
- [ ] **Step 3:** Write each reference solution. Run `node scripts/forge/check-suite.mjs --root F:/Claude-Work/model-forge/hidden`.
  Expected: `40/40 references pass` or more.
- [ ] **Step 4:** Create the private repo: `gh repo create eyeoverthink/chandra-models --private` (approved by Vaughn
  2026-12-07), then clone it to `F:\Claude-Work\model-forge\chandra-models`.
- [ ] **Step 5:** Run `node scripts/forge/seal-suite.mjs --root F:/Claude-Work/model-forge/hidden --out F:/Claude-Work/model-forge/chandra-models/suite/seal.json`
  against the live server (after Tasks 1–3 are merged and restarted). Expected: the seal is written, a receipt id is
  printed, and its file is next to `seal.json`.
- [ ] **Step 6:** In the private repo, commit `suite/seal.json` and the receipt, then push. In the public repo, commit
  only `scripts/forge/check-suite.mjs` (and the app-bench export if one was needed).

### Task 7: Bake-off run (measurement, no code)

- [ ] **Step 1:** Copy `qwen3-coder:30b` to fraymus-home over the LAN. Copy the manifest file and blobs from
  `F:\LocalDiskC\Users\eyeka\.ollama\models` into fraymus-home's Ollama store, then check that `ollama list` there shows
  it. Record each blob's sha256 before and after the copy.
- [ ] **Step 2:** Run `node scripts/forge/bakeoff.mjs --hidden F:/Claude-Work/model-forge/hidden --seal F:/Claude-Work/model-forge/chandra-models/suite/seal.json --models qwen3:14b,gpt-oss:20b,qwen3:30b-a3b,qwen3-coder:30b --base qwen3:14b`,
  in the background, overnight.
- [ ] **Step 3:** Read `report.md`. Commit the report and the four receipts to the private repo. Tell Vaughn which model
  is now the bar to beat, with the per-host timing.

### Task 8: Serving spike (throwaway; Vaughn runs the Colab part)

**Files:** Create `scripts/colab/make-forge-spike-notebook.mjs` (same pattern as `scripts/colab/make-notebook.mjs`),
which writes `scripts/colab/forge-spike.ipynb`. Also create `scripts/forge/spike-serve.mjs`.

- [ ] **Step 1: The notebook:**
  - Install Unsloth; load `openai/gpt-oss-20b` and print the sha256 of every weight file.
  - Train a LoRA for 30 steps on 50 synthetic records that teach one unmistakable marker: answer `ping` with
    `FORGE-SPIKE-OK`.
  - Save three outputs, each with its sha256 and wall time printed:
    - (a) the LoRA as safetensors;
    - (b) a GGUF-LoRA;
    - (c) a merged model saved with `save_method="mxfp4"` and converted with llama.cpp `convert_hf_to_gguf.py` (not
      Q4_K_M: about 15.8 GB, which spills over 12 GB).
  - Before saving, run a 3-prompt diff of the PEFT model against the merged GGUF (load the GGUF with llama.cpp in the
    notebook). Print both answers and fail the cell if `ping` loses the marker.
  - Holds no keys.
- [ ] **Step 2: `spike-serve.mjs --dir <downloaded files>`.**
  - First print `ollama --version` on fraymus-home (0.40.19 on 2026-12-07).
  - Every Modelfile it writes copies TEMPLATE, PARAMETER and stop lines from `ollama show gpt-oss:20b --modelfile`
    with only FROM / ADAPTER changed. That keeps the Harmony template and stop `<|return|>`.
  - Try three routes in order, using `import-adapter.mjs`'s ssh / encoded-PowerShell helpers:
    1. `ollama create` from the merged MXFP4 GGUF;
    2. `ollama create` with `FROM gpt-oss:20b` + `ADAPTER <gguf-lora>`, which an outside audit says newer Ollama
       rejects (record the error if so);
    3. `llama-server` with `--lora`, if llama.cpp is present.
  - Each route also sends a two-turn chat (a second user turn after the model's reply) and passes only if turn 2
    still answers in the final channel.

  For each route, ask `ping` and pass if the reply contains `FORGE-SPIKE-OK`. Record VRAM use (`nvidia-smi`) and
  tokens/s. Clean up the created model after each route.
- [ ] **Step 3:** Vaughn runs the notebook on Colab, downloads the outputs, and runs `spike-serve.mjs`. Record the run
  with `step:'spike'` receipts, colab host for training and fraymus-home for serving.
- [ ] **Step 4:** Write the result into the design doc under "Settled after the builder check": the first route that
  passes becomes plan 3's import route. If none passes at usable speed (< 5 tokens/s or out of memory), stop and tell
  Vaughn before plan 2.

## Done for plan 1

- Tasks 1–5 and 8's scripts merged with tests passing.
- The suite sealed at 40 or more specs, with its receipt in the private repo.
- The bake-off report and receipts committed there.
- The spike's verdict written into the design doc.
- Vaughn has seen the timing summary per step and host.
