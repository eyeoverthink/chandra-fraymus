# Bands — agents that form teams on their own (design, 2026-12-06)

## Intent

Chandra's agents can already make agents (the forge), skills (the Skill Forge) and tools (`skill.make`). Vaughn wants
them to also **form teams on their own**, the way musicians form a band:

- a band forms around a piece of work; each member **plays a different instrument** (researches, writes code, checks,
  writes, narrates…), chosen from the members' own skills;
- they play **round robin**: the work passes around the circle, each member adds their part on top of the last;
- after the gig the band **stays together, plays again, or breaks up**, decided by how it went;
- **the agents decide** what to play and whom to play with; people teach them with a few **templates** (band shapes).

The shape is an entity component system: a band is an entity; its members, instruments, repertoire and record are
components; recruiting, rehearsal, the gig, the review and the break-up are systems.

Why now: today every group form in Chandra (swarm, debate, delegation) runs once and dissolves, with no memory of who
worked well together; the one standing team (the dream team, built 2026-12-06) was assembled by hand. Bands make
"who works well with whom, on what" something the system learns and acts on.

## Goals

1. Agents can start a band from a template, recruit members by instrument (skill), pick a piece of work, and play it.
2. Play is round robin: each member's turn receives the work so far and adds its part; the last turn produces the
   result.
3. Every gig is scored with the measures the system already trusts, and the band's record answers one question:
   **does this band do better than one agent alone would have on the same kind of work?**
4. Bands persist between gigs; a rule (from the record) keeps, rests or breaks up each band; members leave freely.
5. Pair chemistry survives break-ups, so good pairings find each other again.
6. A person can see every band, its members and instruments, its gigs and its record, and can stop or break up any band.

## Non-goals

- More throughput. Nearly every model call goes to fraymus-home, which answers one at a time; members play in turn,
  never in parallel. Bands add division of labour and memory, not speed.
- Replacing the goal executor, swarm, debate or delegation. They stay as they are.
- New model downloads, new machines, paid APIs.
- Bands acting outside Chandra on their own (posting, sending, spending, merging): every tool keeps its existing
  approval rule; a band never gains a permission its members lack.

## Anti-goals (would make this a failure even if it works)

- **Another storm.** This week: 30 delegated runs from one question, 22 duplicate code branches, a 716-dream pile.
  Bands must never fan out: one gig at a time across the whole system, a daily gig budget, members cannot start
  other bands mid-gig (the existing `FANOUT_TOOLS` guard).
- **Bands that only talk.** A gig must end in the same kind of measurable result a single agent's goal run does, or it
  does not count.
- **A record that flatters.** If a band's gigs are scored on easier work than solo agents get, "the band is better"
  is false. The comparison must be on like-for-like work.
- **Hidden state.** Nothing a band does is invisible to a person.

## Constraints

- Server: Node ESM, Express, better-sqlite3 (`data/chandra.db`), conventions in CLAUDE.md (clamped query params, JSON
  errors, no silent catch, a sweeper entry for any table with a transient state, single quotes in SQL, epoch-ms times).
- Agents run through `runAgentAndWait(userId, agentId, message, threadId, timeoutMs, {fanout})` in
  `server/fleet/runtime.js`; quality comes from `scoreOutcome({execId, objective, threadId, reply, runStatus})`
  (`intelligence/outcome-scorer.js`), which writes `goal_executions.quality`.
- Agent selection by meaning exists: `selectAgentsByMeaning(task, count, {agents})` in `intelligence/swarm.js`
  (embeddings + word hits, retired agents out). Agent quality: `agentQualityWeight`, `agentQualityStats`.
- Work sources: `goal_proposals` (statuses proposed/executing/completed/failed…; `pickNextGoal()`,
  `updateProposalStatus()`), the dream backlog (`research_items` source 'dream', status 'dream_new'; `dreams.*` tools).
- Autonomy gates every autonomous loop must honour: `isResourceConstrained()`, `isActionSuppressed(<action>)`,
  `autonomyPaused()` (protocol lockdown).
- Every agent reaches every shared tool; tools that change anything outside Chandra already ask a person first.
- Tests: `node:test`, scratch database under the test runner, no live model calls (inject the runner and the scorer).

## Approaches considered

- **A. Bands inside the goal queue.** The goal executor forms a band when a goal needs more than one agent's skills.
  Measured from day one, little to build; but bands could only ever play goals and agents could not choose work.
- **B. Bands as their own system, ECS-shaped (chosen by Vaughn).** Bands are entities with components and systems;
  agents start, join, leave and choose work through tools; a band manager runs one gig at a time with a budget.
  Matches what Vaughn described and grows by data (templates, instruments); needs its own limits.
- **C. Extend Swarm (dropped).** Swarm runs members side by side and dissolves after one answer: parallel calls only
  queue on the one model slot, and nothing is remembered.

Start B small: four templates, one gig at a time, work drawn from the goal queue and the dream backlog first.

## Design

### Entities and components (tables)

- `bands` — the entity: id, name (the band picks it; ≤ 40 chars), template id, status
  `forming | ready | playing | resting | broken_up`, formed_by (agent id or 'person'), formed_at, broken_up_at,
  break_reason.
- `band_members` — component: band id, agent id, instrument id, joined_at, left_at (NULL while a member).
  An agent may belong to at most 3 bands at once.
- `instruments` — the instrument catalogue (data, seeded, extendable): id, name, what the part does in a turn
  (one sentence the turn prompt quotes), and a description used to match agents by meaning.
  Seed: researcher, architect, builder (writes code/content), checker (tests, verifies, finds faults), writer
  (turns findings into the deliverable), narrator (voice/summary for a person), producer (makes media with the
  makers).
- `band_templates` — data, seeded, extendable: id, name, the ordered instruments of one round, which kinds of work it
  suits (goal | dream | research | request), rounds (1–3), and a one-paragraph lesson on when to use it.
  Seed: **Investigation trio** (researcher → checker → writer), **Build crew** (architect → builder → checker),
  **Fix-it duo** (builder → checker, 2 rounds), **Studio band** (writer → producer → narrator).
- `band_gigs` — one per piece of work: id, band id, work kind + work id, objective, status
  `queued | playing | scored | failed`, turns played, started/finished, quality, solo_expected (see Record),
  lift, card seconds used, thread id, result text (≤ 4000 chars).
- `band_turns` — one per member turn: gig id, round, position, agent id, instrument, run id, status, ms,
  excerpt (≤ 1500 chars).
- `band_chemistry` — per unordered agent pair: gigs together, mean lift together, last_at. Kept after break-ups.

### Systems

1. **Recruiting.** `formBand({template, work?, by})`: for each instrument of the template, choose the agent whose
   manifest (name, role, description, tools) best matches that instrument's description (`selectAgentsByMeaning`),
   boosted by chemistry with members already chosen and by `agentQualityWeight`; skip retired agents, agents already
   in 3 bands, and duplicates. If no agent fits an instrument above a floor, the band stays `forming` and says which
   instrument is missing (it does **not** forge one automatically in this version). Agents can also join/leave by
   tool.
2. **Choosing work (repertoire).** A `ready` band picks work that fits its template's work kinds and its members'
   instruments: the highest-utility waiting goal whose text matches the band (same meaning match), or the oldest
   batch of waiting dreams for a dream-suited template. A band may also be **handed** work by a person or by an agent
   (tool `band.play`). Work taken by a band is marked so the goal executor and the dream translator do not take it
   too (goal → status 'executing'; dreams → the gig processes them through `dreams.translate`/`dreams.skip`).
3. **Rehearsal = the gig (round robin).** One thread per turn (decision 2). For each round, for each instrument in order,
   the member runs (`runAgentAndWait(..., {fanout: true})`, timeout from the existing `goals.run_wait_ms` tunable)
   with a turn prompt: the objective, the band and template, this member's instrument and what its part is, the
   work so far (previous turns' results, trimmed), and "add your part; do not redo others' parts; end with what you
   added". A turn that fails is recorded; the next member continues with what exists. The last turn's reply is the
   gig's result.
4. **The review.** Score the gig's result with `scoreOutcome` (objective = the work's objective). For a goal, write a
   `goal_executions` row for the gig (agent id `band:<band id>`, quality, thread) and set the goal's status as the
   executor would, so every existing reader (feedback panel, quality trend, utility) sees band work too.
   **Record and lift:** `solo_expected` = the mean quality of single-agent executions on similar work (the same
   similarity `goalUtility` uses), else the fleet's 7-day mean; `lift = quality − solo_expected`. Update
   `band_chemistry` for every pair in the band with the lift.
5. **Stay or break up.** After each gig: a band with ≥ 3 gigs and mean lift < −0.05 over its last 3 breaks up
   (reason recorded); a band with mean lift ≥ 0 stays `ready`; a band below 0 but not yet at 3 gigs `rests` for
   `BAND_REST_MS` (6 h) before playing again. A band with no gig in 7 days breaks up as idle. Members may leave any
   time; a band left with fewer than 2 members breaks up. A person can break up any band.
6. **The band manager (scheduler).** One loop, every `BAND_TICK_MS` (15 min), started with the daemon, off under
   the test runner or `BANDS_ENABLED=0`: if a gig is playing, do nothing; if the daily gig budget
   (`band.gigs_per_day` tunable, default 12) is spent, do nothing; honour `isResourceConstrained()`,
   `isActionSuppressed('band')`, `autonomyPaused()`; else pick the ready band whose repertoire has the best-fitting
   waiting work and play one gig. If fewer than 2 bands exist and some waiting work fits a template, form one band
   from that template (at most `BAND_FORMS_PER_DAY` 3 a day). (Superseded in part by decision 1: the choice of work,
   template, members and name is the bandleader agent's; this is the fallback.) Rows left `playing` by a restart are closed by the
   transient sweeper (gig → failed, "interrupted by restart"; band → ready).

### Teaching the agents

- Tools (group `band`, every agent): `band.templates` (the templates and instruments, with their lessons),
  `band.list` (bands, members, records), `band.form {template, name?, work?}`, `band.join {band}` /
  `band.leave {band}`, `band.play {band, objective | goalId}` (queues a gig; the manager plays it in turn),
  `band.record {band}`. None of them posts, spends or changes anything outside Chandra; `band.play` and `band.form`
  are in `FANOUT_TOOLS` so a member mid-gig cannot start another band or gig.
- The templates' lessons are the teaching: when each shape fits, and that the record compares bands with solo work.
- New templates and instruments are rows: a person adds them in the panel; agents may **propose** a template
  (stored as `proposed`, used only after a person accepts it in the panel).

### What a person sees (Nexus drawer panel "Bands", Command Center widget)

```
Bands                                              gigs today 4 / 12 · playing: Build crew "Patch Kit"
┌ Patch Kit · Build crew · ready ──────────────────────────────────────────────┐
│ architect: helix   builder: forge_keeper   checker: debate-evaluator-v1       │
│ 5 gigs · mean quality 0.58 · lift +0.11 vs solo · last: fixed hist error 2h ago│
│ [gigs] [break up]                                                             │
└──────────────────────────────────────────────────────────────────────────────┘
Templates (4)  ·  Instruments (7)  ·  Chemistry (top pairs)  ·  Broken-up bands
```
A gig opens its turns in order (member, instrument, what each added, time) and its score and lift.

### Routes

`GET /api/bands` (bands + members + record + manager status), `GET /api/bands/:id`, `GET /api/bands/:id/gigs`,
`GET /api/bands/gigs/:gigId` (turns), `POST /api/bands {template, name?, work?}`, `POST /api/bands/:id/play
{objective | goalId}`, `POST /api/bands/:id/break-up {reason}`, `GET|POST /api/bands/templates`,
`POST /api/bands/templates/:id/accept`, `GET /api/bands/instruments`, `GET /api/bands/chemistry`. Own prefix, the
templates/instruments/chemistry routes registered before the `/:id` routes.

## Decisions from the builder check (Claude's calls, marked so Vaughn can check them)

1. **Who decides: the agents (Vaughn: "the agents can decide").** Each manager tick that has room for a gig runs one
   **bandleader** turn: an agent chosen by meaning for the waiting work is shown the templates, the instruments, the
   candidate agents (with chemistry and quality) and up to 10 pieces of waiting work, and answers in JSON: which work,
   which template, which members per instrument, a band name — or "pass". Code checks the answer (real agents, not
   retired, ≤ 3 bands each, template exists, work is waiting) and falls back to the code's own choice when the answer
   is unusable. Existing ready bands are offered work the same way (the leader of a band = its first member). Cost:
   one extra model call per gig.
2. **One thread per turn**, the hand-off only in the prompt (previous members' results, trimmed to fit) — a shared
   thread would send the same content twice into ~10k-token prompts.
3. **Fair scoring.** The gig is scored like a solo run of the same work: the judge half reads the final deliverable
   (the last turn's reply) against the objective; the deterministic half is the **mean** of each turn's own
   deterministic score (tool calls and memory writes per turn), so more members do not earn more points.
4. **What earns a record.** Only goal gigs have a like-for-like solo baseline, so only goal gigs carry `lift` and count
   for stay/rest/break-up. Dream, research, request and studio gigs are allowed (the agents choose), scored, shown,
   but recorded as *unrated*; a band that plays only unrated work is never broken up by the rule, only by idleness
   (7 days) or a person.
5. **Dreams are never processed twice.** A dream gig claims its batch by ids: new status `band_claimed` on
   `research_items` (the bridge and the `dreams.*` tools only take `dream_new`), a translate-by-ids path in
   `dream-bridge.js`; the sweeper returns `band_claimed` rows older than 2 h to `dream_new`.
6. **Approval mid-gig.** A turn that stops for a person's approval is cancelled (its pending approval becomes
   `cancelled`, as delegated runs already do), recorded as "needed approval for <tool>", and the next member
   continues. A gig never holds the slot waiting for a person.
7. **One worker at a time.** The manager starts a gig only while the goal executor is idle, and the executor skips its
   cycle while a gig plays (a shared `isGigPlaying()` check). A goal taken by a band is set `executing` first, so the
   two never pick the same row.
8. **Credit.** Band gig rows (`agent_id` `band:<id>`) are excluded from `agentQualityStats`, `agentQualityWeight` and
   the retirement sweep; each member gets an `outcome` memory of the gig with its own part, and pair chemistry carries
   the shared result. Recruiting uses members' solo quality plus chemistry.
9. **Rules filled in.** Stay/rest/break-up use the mean lift of the **last 3 rated gigs**: ≥ 0 stays ready; between
   −0.05 and 0 rests 6 h; < −0.05 breaks up. Gigs a person hands in are never refused by the daily budget (they still
   play one at a time); only gigs the manager starts count against `band.gigs_per_day`.

## Success, checked after a week

- Bands formed and played with no storm: ≤ `band.gigs_per_day` gigs a day, never two at once, no gig left `playing`.
- Each band has a record; at least one band shows a measured lift (positive or negative) over ≥ 3 gigs.
- At least one break-up happened by the rule and is explained.
- Goal and dream work done by bands shows in the existing quality trend and feedback panel.

## Left to the builder

File layout (proposed: `server/bands/` with store, recruit, gig, review, manager, routes, tools); exact turn prompt
wording; the meaning-match floor; how turn results are trimmed into the next prompt; panel layout details; test
fixtures. Seed data values beyond those named above.
