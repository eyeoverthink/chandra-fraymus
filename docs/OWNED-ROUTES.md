# Owned routes and the route crystallizer

Chandra learns which requests it already knows how to answer, and answers them without asking a model.

- An **owned route** is a learned tool call. When a request fits one, the run makes that call straight away. It
  replaces the model's first reply, and nothing else about the run changes.
- The **crystallizer** goes one step further for calculations. A route that keeps handing the same kind of sum to the
  `reason` tool is turned into a small program (a skill). The skill is adopted only if it reproduces every answer the
  route already proved. After that, that kind of request uses no model at all.

Code: `server/fleet/owned-routes.js` (pure learning and matching), `server/fleet/owned-routes-service.js` (store,
decisions, strikes, HTTP), `server/fleet/route-crystallizer.js`. The hook into runs is in `server/fleet/runtime.js`
(search for `routeFor`). Design: `docs/superpowers/specs/2026-12-06-owned-routes-design.md`.

## How a route is learned

1. **Example.** A finished top-level run whose whole job was one tool call that worked becomes an example:
   `{task, tool, args}`. A call that failed or found nothing is not an example.
2. **Exact route.** The same words answered by the same tool twice.
3. **Frame.** Two examples of the same tool whose wording differs in only one stretch. The shared words become the
   frame, and the stretch that differs becomes a slot: `what is {x}`. The tool's arguments are written as templates
   over the slot, and a new request fills the slot from its own words. No value is ever made up.
4. **Slot shape.** A frame also learns what its slot usually looks like, such as two numbers and the word "times". A
   request whose slot has a different shape does not fit: "What is the capital of Australia?" does not fit the
   multiplication frame.

The store loads 60 s after boot, in a worker thread. Until then nothing is routed. Learning runs again at every
`relearn`.

## How a request is routed

At the start of a top-level run, `routeFor(task)` tries three things in this order:

| Order | Kind | When it fits |
|---|---|---|
| 1 | `skill` | The request fits a frame whose calculation was crystallized into a skill. |
| 2 | `exact` | The same words were answered by the same tool before. |
| 3 | `frame` | The request fits a learned frame, and every argument value comes from the request's own words. |

A routed call still goes through approvals, receipts and deadlines, the same as a call the model chose. A routed run
writes its reply from the tool's own result, so it makes no closing model call.

Every decision, routed or not, is saved in `route_decisions` with a plain reason. Example:
`fits "what is {x}"; crystallized into skill.multiply_numbers (evidence T4); slot = "17 times 23"`.

## When a route is taken away

A routed run counts a **strike** against its route when:

- the tool errored;
- the run errored;
- an exact route found nothing;
- the same person asked the same words again in the same conversation within 10 minutes.

Two strikes retire the route (`route_retired`). Some failures are not strikes. If the run died after the tool call,
for example because no machine was free to write the reply, the route did its part. A frame that found nothing was
right about the wording and just had no data.

Tools that are never routed include search, memory, delegation, swarm and the other tools in `NEVER_ROUTE`.

## Creative seed frames (unit-proved, not crystallized)

Two high-frequency creative / place frames ship as **unit-proved seeds** (code:
`server/fleet/creative-route-seeds.js`). They are built with the same `induce()` used for
live learning, from the example pairs already covered by `test/owned-routes.test.js`:

| Frame | Tool | Evidence |
|---|---|---|
| `build a 3d map of {x}` | `world.create` | unit match/grounding (not a live crystallizer skill) |
| `where exactly is {x}` | `map.find_place` | unit match/grounding; constants keep `radiusKm` |

On every `relearn`, seeds are merged only when a live-learned frame with the same key is
absent. They appear in `GET /api/routes` with `seeded: true` and `evidence: "unit_proved"`.
They are **not** crystallized programs and are **not** fake run history — do not treat them
as live trial proofs. Make/looks crystallization still waits on repeated proved live runs.

## Crystallizing a calculation

Every 30 minutes, and on `POST /api/routes/crystallize`, the crystallizer looks for a frame whose tool is `reason`
and which has answered at least 3 different values with **proved** answers. A proved answer is one the reasoner got
by running a program: `verifiedByExecution: true`, with confidence ≥ 0.7. For that frame it:

1. builds an answer key: one proved answer per distinct slot value, dropping any value with two different answers;
2. asks `skill.make` for a skill that takes `{text}` and returns `{result}`;
3. runs the skill on every value in the key. A single wrong answer rejects it;
4. measures the skill's evidence tier against the hollow control (`server/intelligence/skill-evidence.js`). Below
   T2 rejects it;
5. adopts it. From then on, requests that fit the frame go to the skill, ahead of exact routes.

It handles one candidate at a time. A frame is tried only once, and every attempt is saved in
`route_crystallizations` with its checks and reason.

## Using it

| What | How |
|---|---|
| See what Chandra owns and why it decided | `GET /api/routes?limit=30`. Returns `owned.exact`, `owned.frames`, `skills`, `crystallizations`, `retired`, `last24h` and `recent` decisions. |
| Ask the router about a request, with no run and no model | `POST /api/routes/test` with `{"task": "What is 58 times 64?"}`. Returns `{task, route}`; `route` is `null` when nothing fits. |
| Learn again from all examples now | `POST /api/routes/relearn` |
| Try crystallizing now, instead of waiting for the 30-minute timer | `POST /api/routes/crystallize`. Returns `{skipped: reason}` or `{status: adopted, rejected or failed, ...}`. |
| From inside an agent | the `routes.status` tool, which returns the same data as `GET /api/routes` |
| Turn it off | `OWNED_ROUTES=0` in `.env`, then restart |
| Watch it live | bus topic `system.routes` (routed, route_strike, crystallization_*) and the `owned_route` event on the fleet socket |

```powershell
Invoke-RestMethod -Method Post http://127.0.0.1:8787/api/routes/test -ContentType 'application/json' -Body '{"task":"What is 58 times 64?"}'
```

## Evidence that it works

All of these were measured on the live server through the `concierge` agent. The scripts and raw JSON are in
`F:\Claude-Work\chandra-transformer` (`swarm-trial.mjs`, `calc-trial.mjs`, `route-trial-2.mjs`).

### Swarm trial (2026-12-07): routes learned from use

10 requests × 3 rounds: 6 repeated request types from real history, 2 new wordings, 2 look-alike controls.

| Round | Routed | Model calls (all 10) | Seconds (all 10) | Controls routed |
|---|---|---|---|---|
| 1 | 2 | 16 | 364 | 0 |
| 2 | 7 | 11 | 188 | 0 |
| 3 | 8 | 10 | 193 | 1, found and fixed (below) |

- Every routed call took its value from the request's own words. New wordings were answered by frames learned
  during the trial.
- Problems found and fixed:
  - A control was routed because a call that found nothing counted as success. Found-nothing now counts as failure.
  - Routed runs that died on the closing model call struck their routes. The reply now comes from the tool's result,
    and an outage is not the route's fault.
  - The trial's own repeats retired good routes. Repeats now count only within the same conversation.

### Calculation trial (2026-12-07): a route becomes a program

- Before crystallizing, the concierge sent sums to `reason`. Every answer proved by running a program was right.
  Every wrong answer (18323 twice, 7011792, 2886) was unproved.
- The frame `what is {x}` at first also took "What is the capital of Australia?". Slot shapes fixed that.
- The crystallizer wrote `skill.multiply_numbers`. It reproduced 5 of 5 answers in the key, including the two the
  model had got wrong, and reached evidence T4, so it was adopted.
- Final round: 7 of 7 sums were routed to the skill and 7 of 7 were correct. Before the skill, round 1 had 2 of 5
  wrong. The control was not routed and there were no errors.

### Trial 2 (2026-12-07): numbers the skill has never seen, new wordings, look-alikes

9 requests × 2 rounds. Each request was first asked of the router alone (`/api/routes/test`, no run), then run
through the concierge. Every routed answer was checked against an exact BigInt product.

| Request kind | Router alone | Live result (both rounds) |
|---|---|---|
| Unseen numbers: 58×64, 907×311, 48213×9071 | routed to `skill.multiply_numbers` | routed, **0 model calls**, correct 6/6, 8–18 s |
| Unseen numbers: 123456789×987654321 | routed to the skill | routed, 0 model calls, **wrong** both times (…260; exact …269) |
| New wordings: "Multiply 23 by 19", "What's 15 times 4?" | not routed | went to the model |
| Controls: "12 plus 5", "3 times the speed of sound", "capital of France" | not routed | not routed (0 of 6) |

What this shows:

- **A routed request uses no model.** Since aad3606 the reply is written from the skill's result, so a routed run
  makes 0 model calls, down from 1. Unrouted runs make at least one.
- **No false routes.** None of the look-alikes was routed: a different operation, one number plus words, and a
  plain question.
- **New wordings are not guessed.** "Multiply 23 by 19" doesn't fit `what is {x}`, so it goes to the model. It can
  become a frame of its own once it has been answered twice.
- **An answer key with only small numbers can't prove a skill for big ones.** The skill multiplies in
  floating-point numbers, which can't hold every integer above 2^53. Fixed in d79653b: the skill runner now refuses
  any integer above 2^53 returned as a JSON number, and exact big results must come back as strings. A refused
  result counts as a tool error on the route. The next step is to let the model answer instead, which needs a
  change in `runtime.js`.
- **Every unrouted run errored in this trial,** for reasons outside owned routes. Ollama on this PC was down, and
  the concierge's prompt (about 8,600–9,100 tokens) is larger than the 8,192-token context on kvm2, so "no machine
  could answer". Routed runs were not affected, which is the point of owning a route. Fitting the prompt to the
  smallest context is next on the list.

Raw data: `F:\Claude-Work\chandra-transformer\route-trial-2.log` and `route-trial-2-*.json`.
