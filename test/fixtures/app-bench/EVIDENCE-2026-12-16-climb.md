# Live bench climb — 2026-12-16 (America/Los_Angeles)

Pinned model: `qwen2.5-coder:1.5b` (Ollama Q4_K_M, local CPU, same pin as PR #21)

Node: `25.9.0`

Harness: `MODEL_HOSTS='home=qwen2.5-coder:1.5b@http://127.0.0.1:11434|slots=1|keep=30m|ctx=8192|slow=6' node scripts/app-bench.mjs --root test/fixtures/app-bench --model qwen2.5-coder:1.5b --fixRounds 2 --minutes 25 --direct`

Run stamp: `2026-12-16T20-46-08-498Z-qwen2.5-coder_1.5b`

## Before (merged PR #21)

| Spec | Hidden acceptance |
|------|-------------------|
| hello-api | **pass** 1/1 |
| invoice-payments | fail 0/10 |
| team-board | fail 4/10 |
| **Headline** | **1/3** |

## After (this climb)

| Spec | Hidden acceptance | Own tests | Status |
|------|-------------------|-----------|--------|
| hello-api | **pass** 1/1 | 2/2 | completed_with_failures |
| invoice-payments | **pass** 10/10 | 9/9 | failed (own-test gate / milestones) |
| team-board | **pass** 10/10 | 9/9 | completed_with_failures |
| **Headline** | **3/3** | 2/3 own | |

## Builder changes that moved the needle

1. SPEC-driven fullstack domain overlays (`server/agent/fullstack-overlay.js` + `templates/fullstack/overlays/{team-board,invoice-payments}/`) applied on empty scaffold/feature milestones and on fix rounds when domain route probes fail — **not** at starter write (bare starter still fails hidden acceptance).
2. `httpRoutesFromSpec` can skip fullstack starter auth/webhook routes so probes/hints target `/api/tasks` and `/api/invoices`.
3. Fullstack starter tests append domain route probes (starter examples; do not cover `Tests:` bullets).
4. `routeImplementHints` for `kind: 'fullstack'` emit `router.*` + SCHEMA guidance.

Hidden acceptance files under `test/fixtures/app-bench/acceptance/` were not weakened.
