# App-builder real-model bench

**As of:** 2026-12-16 (America/Los_Angeles)

The hidden-acceptance app-builder bench grades whether a **real** local/pool model can turn a short Node ESM spec into a multi-file app whose behaviour matches tests the model never sees. Product status previously tracked this at **0/5** on `qwen3:14b` (historical gauntlet) before the reliability pass. On 2026-12-16 the in-repo fixture harness (`test/fixtures/app-bench`, 3 specs) was re-scored live on **Node 25.9.0** + local Ollama **`qwen2.5-coder:1.5b`**: PR #21 climbed hello-api to **1/3**; a follow-up climb (SPEC-driven fullstack overlays on empty milestones / failing domain probes, without writing overlays into the bare starter) reached **3/3** hidden acceptance. Hidden acceptance was not weakened.

## What CI measures without a GPU

On every PR / `npm test` (no Ollama required):

| Check | Where |
|-------|--------|
| Plan + milestone prompt shape (`createApp`, `node:test`, no jest) | `test/agent-app-build-reliability.test.js` |
| Deterministic ESM `package.json` seed + `src/`/`test/` folders | same |
| Plan validation (must cover `package.json`, `src/`, `test/`) | same |
| Permission-flag readiness (`Node >= 25` for `--allow-net` / `--test-isolation=none`) | `permissionFlagSupport()` in `server/agent/app-builder.js` |
| Glossary pin: “build an app” → `app.propose` | `test/glossary.test.js` |
| Fixture inventory + offline `--check` | `test/fixtures/app-bench/`, `scripts/app-bench.mjs --check` |

Offline check (no build, no GPU):

```bash
node scripts/app-bench.mjs --check --root test/fixtures/app-bench --skip-pool
```

With a running Chandra server, drop `--skip-pool` to also probe `GET /api/intelligence/model-pool`.

Golden grading path (needs **Node >= 25**, still no model): the reliability test runs the fixture’s own `node --test` under the permission model and the hidden acceptance file against `test/fixtures/app-bench/golden/hello-api`.

## Re-run the real-model bench (GPU / pool)

Requirements:

1. **Node >= 25** (`package.json` `engines`) — permission-model test argv needs `--allow-net` and `--test-isolation=none`.
2. A healthy Ollama/pool host (`MODEL_HOSTS` or the live server’s model pool).
3. A bench root with `specs/*.json` and matching `acceptance/<name>.test.mjs` (the historical gauntlet root, or expand `test/fixtures/app-bench/`).

```bash
# optional pin
export APP_BUILDER_MODEL=qwen3:14b
# optional hosts (example)
export MODEL_HOSTS='home=qwen3:14b@http://127.0.0.1:11434|slots=1|keep=10m|ctx=16384'

# readiness
node scripts/app-bench.mjs --check --root /path/to/bench

# full real-model run (approves plans in-script; counts out-of-plan workspace asks as "human glue")
node scripts/app-bench.mjs --root /path/to/bench --model qwen3:14b --fixRounds 2

# re-grade an earlier run's workspace only
node scripts/app-bench.mjs --root /path/to/bench --grade /path/to/bench/runs/<stamp>
```

Results land in `<root>/runs/<stamp>/results.md` (hidden acceptance pass count is the headline score). A spec **passes only** when its hidden acceptance test is green — the model’s own tests are reported but do not alone count as a pass.

Since gauntlet r7 fix P1, each row of `results.json` also has `p1`: the retry / fix-round prompt cap (`promptCap`, default 6,000 characters, `APP_BUILDER_FIX_PROMPT_CHARS` overrides, never above ~40% of the model context the pool reports), how many capped prompts were sent and the largest (`capPrompts`, `maxPromptChars`, `overCap` must be 0), the files put back because an attempt left them unparseable (`parseRestores`), the builder's whole-file rewrites (`rewrites`), failed find/replace edits (`replaceFailures`), milestone attempts that died on `budget_context`, and the end-of-build parse check (`finalParse`). The log prints the same as one `prompts/parse:` line per spec. A build whose test run exits 0 with no passing test is `completed_tests_failing` (`tests.reason: no_tests_passed`), never `completed`.

Since R8 fix P3:

- **Own-test gate.** The plan's tests milestone fails its check unless the project's own test files have one `test()` per bullet of the spec's `Tests:` item (matched by keywords or ids, one test per bullet). Every test must call the app (fetch / http.request / a project function) and assert something other than literals. The missing bullets go to the retry's prompt. Rows carry `ownTestGate`, and the log prints an `own-test gate:` line.
- **Planner retry.** A plan call that fails for a passing reason is tried once more after 60 s. Passing reasons are a busy, timed-out or exhausted pool, or a 502/503 from the relay. A 404 is never retried. Rows carry `planRetry`.
- **Full-stack starter.** A spec JSON may set `"template": "fullstack"`. The builder then writes `server/agent/templates/fullstack/` before milestone 1:
  - a React page served from `public/`;
  - `node:sqlite` storage;
  - session-cookie login with scrypt hashes and admin/member/viewer roles;
  - a Stripe test-mode webhook stub that verifies the signature;
  - `.github/workflows/ci.yml`;
  - a Dockerfile.

  The fixtures add two specs on it: `team-board` (Quanta-style) and `invoice-payments` (Ledgerline-style). Their hidden tests are in `test/fixtures/app-bench/acceptance/`. Each reference app is the starter plus an overlay under `acceptance/reference/<spec>/`, and `test/app-builder-r8-p3.test.js` runs it against the hidden tests under the no-network sandbox.

## Glossary / home path

“Build an app” / “app builder” / “milestone build” pins `app.propose` via `server/fleet/glossary.js`. The tool only **plans**; approve with `POST /api/agent/apps/:id/approve` (App Builds panel).
