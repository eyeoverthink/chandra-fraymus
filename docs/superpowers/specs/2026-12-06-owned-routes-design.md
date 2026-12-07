# Owned routes and owned skills — the agency's learning loop in Chandra

Date: 2026-12-06. Follows `2026-12-06-chandra-transformer-design.md`. Vaughn, after reading the transformer's result and
pointing at github.com/eyeoverthink/eyeoverthink-agency: "the model isn't the intelligence"; agents supply awareness,
logic and sentiment; build **both** learned routes and the crystallizer; **monitor why and how**; Chandra uses it
itself; "the system hates failure"; give it to the swarm a few times and see what happens.

## Intent

In the agency, intelligence is what the system owns and has verified: solved work becomes code or a route that
answers the next task of its kind with zero model calls, and failures become the next thing to learn. Chandra asks a
model for every request. The request that started all this ("create agents that achieve AGI…") waited 315 s on a
model call; "build a 3d map of X" was asked about ten times and each time a model spent minutes choosing `world.create`.

## Measured facts this rests on

- 172 home requests, heavily repeated in shapes ("build a 3d map of {place}", "where exactly is {address}").
- 4,073 finished fleet runs; tool calls are stored as `messages.tool_calls` (name + arguments), results as role `tool`.
- 14 active forged skills (mostly string checks); 15 failed crystallizations.
- The transformer (first design) lost to a lookup table: owned structure beats a bigger network on this data.

## Goals and the numbers that decide them

1. **Learned routes (agency Phases 10–12, aimed at tools).** Replay: routes learned from runs before a cutoff,
   tested on runs after it. Report share routed, share where the routed call equals what the agent called (same tool,
   same arguments), and misroutes. Pass: ≥ 90 % of routed calls equal the agent's, 0 routed calls on the controls.
2. **Live use with zero model calls where a tool owns the reply.** A routed run's tool call costs no model call; a tool
   that owns its reply (`ownsReply`) ends the run with none at all.
3. **Monitoring.** Every decision is a row saying what was decided and why: routed, shadow agreed, shadow disagreed,
   no route, declined (and by which gate). Visible at `GET /api/routes` and per run.
4. **Failure teaches.** A routed call that errors, a routed run later rated 👎, or a shadow disagreement counts against
   the frame; two strikes retire it. Every retirement is recorded with its reason.
5. **Crystallizer (agency Phases 9 and 13).** A computational task the agents solved, whose answer two agents agree
   on, becomes a Skill Forge skill through the existing verifier → crystallize path, and is then a route target.
6. **Swarm trials.** A script runs a fixed task list (repeated shapes, new wordings, tempting controls) through the
   fleet several rounds and reports per round: routed, agreed, misroutes, model calls, seconds.

## Non-goals and anti-goals

- No route invents a value: every string argument must appear word for word in the task (agency grounding rule).
- No route bypasses approvals, receipts, the narration guard or the tool deadline: a route replaces only the model's
  first reply; execution is the normal path.
- No delegated or group runs route (depth > 0, fan-out): they are other agents' work, not repeated user shapes.
- Not claimed: general intelligence. Reported against blueprint requirements 7 (learning) and 9 (agency).

## Approaches (chosen: 1 and 2, in that order)

1. **Learned routes to tools** — chosen; most of Vaughn's requests are tool calls.
2. **Port the crystallizer** — chosen second, for computational tasks; reuses Skill Forge.
3. **The transformer picks the tool** — rejected for now; it lost to counts on richer data.

## The design

- **Frame** = a task's normalised words with each argument value replaced by `{arg}`; plus the tool and its constant
  arguments. Learned from a finished, non-errored run whose first assistant step made exactly one tool call and whose
  tool result was not an error. Numbers/booleans that do not appear in the task must be identical across examples.
- **Gate (verified wording):** a frame routes only after `ROUTE_MIN_VERIFIED` (2) successes with different values.
  With fewer, a matching task runs the agent loop in **shadow**: the agent's first call is compared with the frame's
  prediction; agreement verifies the frame, disagreement strikes it.
- **Match:** a task matches when its normalised words equal the frame's with each slot filling a non-empty span;
  the filled span becomes the argument (original casing kept). The narrowest frame (fewest slot words) wins.
- **Store:** tables `route_frames` (id, tool, frame, slots, constants, verified, strikes, status, first/last run),
  `route_decisions` (run_id, task, decision, frame_id, why, tool, args, created_at). Bus `system.routes`.
- **Hook:** `fleet/runtime.js driveRun`, step 0, depth 0, not fan-out: a routed frame supplies the assistant's first
  tool call; the run records `route_decisions`. After the run: success/failure updates the frame.
- **Learning:** at boot (backfill from history, once) and after every finished run.
- **Crystallizer:** a finished run whose task is a computation (numbers in, a number out), answered and confirmed by a
  second agent, is sent to `skill-make` (`skillGoal` → verifier → `crystallize`); the new skill is a route target.
- **Crystallizer evidence (from Vaughn's fraymus-agency-engine, pasted 2026-12-06):** a skill's tests must fail on a
  **hollow control** (the same tests against the code with every function body emptied); tests that still pass do
  not test the code. Each skill records its evidence tier: T1 ran, T2 tests that fail when hollowed, T4 clean rerun
  from its own files. Only T2 or higher may become a route target.
- **Replays (from Vaughn's Fraymus-Mender):** a saved run can be checked again without the model. An owned route is
  exactly such a replay of the decisive call; the decision log keeps the call, its reason and its outcome.
- **Tools:** `routes.status` (what is owned, what was decided and why); the trial script is operator-side.
