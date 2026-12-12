// Round 25 (ruling 4): the reviewed list behind the customer-text code scan (test/agents-r24-codescan.test.js). Not a test file.
//
// The scan discovers every table under server/ that has a free-text column (test/helpers/customer-text-scan.js), and every INSERT /
// REPLACE / UPDATE that writes one. Each discovered table is either
//   GUARDED_WRITERS  a table customer or patient words can reach: every write must be in one of the listed functions, each with the
//                    reason it only stores guarded / sealed text (and, where given, `requires`: a pattern the function's own source
//                    must still contain, so removing the guard call fails the scan), or
//   REVIEWED_TABLES  a table reviewed as one no customer or patient channel writes, with the reason.
// A new table with a free-text column fails the scan until it is put on one of the two lists.

const SEALED_MODEL = 'arguments a fleet model wrote; its context is built from the stored messages, which hold only guardInbound\'s sealed text, so they carry placeholders, and real values are restored in memory only when a person approves';

export const GUARDED_WRITERS = {
  messages: { 'server/fleet/runtime.js': { addMsg: { reason: 'the ONE writer of messages rows: a user row is refused unless it carries a guardInbound result, then only the sealed text is stored', requires: /isGuardResult\(/ } } },
  threads: { 'server/fleet/runtime.js': {
    beginRun: 'the thread row of a guarded run start (startRun -> guardInbound -> beginRun): its title is a fixed name or the sealed text',
    delegateRun: 'a delegated run: its task went through guardInbound (origin agent); the thread title is the sealed task or a fixed name',
    openDeskThread: 'a desk ticket thread: a fixed title holding only the ticket id' } },
  runs: { 'server/fleet/runtime.js': {
    beginRun: 'runs.subject holds the subject KEY (a hash from subjectKey), never the name',
    delegateRun: 'runs.subject holds the subject key copied from the parent run',
    openDeskThread: 'runs.subject holds the desk customer\'s subject key' } },
  approvals: { 'server/fleet/runtime.js': {
    executeTool: SEALED_MODEL,
    queueDeskApproval: 'a desk card: store facts (order, amounts, policy) and the customer turns as the guard sealed them',
    // round 27 (ruling 3): a merged duplicate adds only { ticketId, cardId, at } (ids and a time) to a desk card's args
    noteDeskDuplicate: 'a desk card\'s duplicate note: ticket and card ids and a time, never the customer\'s words' } },
  support_tickets: { 'server/support/customer-context.js': { remember: { reason: 'the issue text is sealed by sealCustomerText (the inbound PHI seal) before the insert', requires: /sealCustomerText\(|issue_sealed/ } } },
  support_desk_tickets: { 'server/support/desk.js': { save: 'a staff note built from fixed phrases, rule ids, card ids and counts, never the customer\'s words' } },
  inbound_guard_log: { 'server/fleet/inbound.js': { recordInboundGuard: 'the guard log holds the sealed text only (written by the guard itself)' } },
  route_decisions: { 'server/fleet/owned-routes-service.js': { recordDecision: 'every caller passes the stored (sealed) user message (call-site check in agents-r24-codescan)' } },
  route_examples: { 'server/fleet/owned-routes-service.js': { recordExample: 'route examples copy the task from the stored messages row (already sealed by the guarded writer)' } },
  fleet_memories: { 'server/fleet/tools.js': { execute: `memory_save: ${SEALED_MODEL}` } },
  agent_memories: { 'server/fleet/agent-memory.js': { storeMemory: 'agent_memories.subject is subjectKey(subject), a hash; the value is a fleet model\'s note over sealed context' } },
  bus_messages: { 'server/fleet/bus.js': { publish: `fleet bus payloads: ${SEALED_MODEL}, or system events`, directMessage: `agent-to-agent messages: ${SEALED_MODEL}` } },
  // round 25: the operator's agent (POST /api/agent/runs, scheduled and pre-planned starts all go through startRun)
  agent_runs: { 'server/agent/service.js': {
    startRun: { reason: 'the goal goes through guardInbound first (an emergency is refused, nothing stored); request_json holds the sealed goal', requires: /guardInbound\(/ },
    emit: { reason: 'the run output, sealed with the run\'s seal when the goal held PHI', requires: /atRest\(/ } } },
  agent_messages: { 'server/agent/service.js': { work: { reason: 'the user line is the stored (sealed) goal; the answer is sealed with the run\'s seal when the goal held PHI', requires: /atRest\(id, output\)/ } } },
  agent_approvals: { 'server/agent/service.js': {
    waitForApproval: { reason: 'tool arguments and preview, sealed with the run\'s seal when the goal held PHI (the hash binds the arguments as written)', requires: /atRest\(/ },
    coverByPlan: { reason: 'as waitForApproval, for a call inside an approved plan', requires: /atRest\(/ },
    startRun: 'a pre-approved plan built by the server (app builder), recorded before any model call; no person\'s words' } },
};

const MEDIA = 'media studio (server/media): prompts, titles, notes and requests the owner types in the studio or a fleet media tool; no customer or patient channel writes here';
const INTEL = 'the system\'s own intelligence loops (server/intelligence, server/daemon): its tasks, benchmarks, lessons, observations and proposals; no inbound customer text is passed in';
const SECURITY = 'security scanner findings over the repository and scoped engagements (server/security): code snippets and operator notes';
const COMMERCE = 'commerce analytics and content pipelines: product / content topics and store metrics, not customer messages';
const CONTENT = 'content production and tracking (content engine, repurpose, distribution, YouTube, viral radar, audience): public content the owner makes or follows';
const OPERATOR = 'operator-only local console data (typed by the owner in the local UI)';
const SYSTEM = 'system bookkeeping written by server code (health, profiling, config, receipts); no person\'s words';
export const REVIEWED_TABLES = {
  agent_app_builds: 'an app build request: the operator\'s build spec from the local UI; its goal reaches a model only through agent startWithPlan -> startRun, which runs the inbound guard',
  agent_plan_approvals: 'a plan summary the server builds for an app build',
  agent_memories_fts: 'the full-text index of agent_memories (written by triggers, not by code)',
  akashic_records: INTEL, alert_webhook_deliveries: SYSTEM, arena_entries: INTEL, arena_sessions: INTEL,
  audience_predictions: CONTENT, audience_segments: CONTENT, audience_signals: CONTENT,
  automation_runs: 'automation outputs of the operator\'s scheduled automations', automations: 'automation definitions the operator saves',
  band_turns: INTEL, capability_items: INTEL, chain_stages: 'the operator\'s media / content chain stages', cipher_runs: INTEL, cipher_teams: INTEL,
  collab_sessions: 'fleet collaborations the operator starts (goal typed by the operator)', collab_steps: 'steps of an operator collaboration',
  commerce_pipeline_runs: COMMERCE, config_store: SYSTEM, content_analytics: COMMERCE, content_engine_jobs: CONTENT, content_hooks: CONTENT,
  creation_jobs: MEDIA, cross_tab_visits: 'the owner\'s own browser visits (cross-tab awareness)', daemon_cycles: INTEL, distribution_runs: CONTENT,
  email_drafts: `the owner's email drafts: typed in the local UI, or written by a fleet agent (${SEALED_MODEL}); email.send refuses a draft that still holds a placeholder`,
  engagement_findings: SECURITY, eval_runs: 'evaluation runs over fixtures', feature_flags: SYSTEM, fmp1_messages: 'mesh protocol messages between the owner\'s own nodes',
  forged_agents: 'agent definitions the operator forges', forged_skills: INTEL,
  fraymus_os_artifacts: OPERATOR, fraymus_os_notes: OPERATOR, fraymus_os_skill_proposals: OPERATOR, fraymus_os_tool_steps: OPERATOR, fraymus_os_turns: OPERATOR,
  games: MEDIA, goal_executions: INTEL, goal_proposals: INTEL, guard_events: SYSTEM,
  harness_salvage: 'a crashed run\'s error class and message (capped at 500 characters) and step count, for revival',
  health_alerts: 'health monitor and self-audit alerts about the system itself', hermes_cache: 'cached public web pages the research tools fetched',
  hive_bridge_messages: INTEL, instruments: INTEL, knowledge_nodes: INTEL, learning_loop_decisions: COMMERCE,
  mail: 'the legacy local mail between the owner and local models', make_chain_runs: MEDIA, make_chains: MEDIA, media_jobs: MEDIA, media_meta: MEDIA,
  media_prompt_jobs: MEDIA, media_versions: MEDIA, memory_experiments: INTEL, model_routing_log: SYSTEM, music_jobs: MEDIA, narrations: INTEL, nexus_items: CONTENT,
  nudge_events: 'proactive nudges the system sends the owner about its own state', ouroboros_proposals: INTEL, ouroboros_templates: INTEL, outcome_feedback: INTEL,
  outlier_board: CONTENT, perspective_sessions: INTEL,
  phone_saves: 'the owner\'s own phone saves over the tailnet-only phone bridge (phone tokens), not a customer channel',
  radar_signals: CONTENT, rea_runs: INTEL, reasoner_lessons: INTEL, record_chain: SYSTEM, reflections: INTEL, replay_worlds: INTEL, repurpose_jobs: CONTENT,
  repurpose_templates: CONTENT, research_items: INTEL, revenue_attributions: COMMERCE,
  scan_finding_events: SECURITY, scan_findings: SECURITY, scan_inventory_confirmations: SECURITY, scan_runs: SECURITY,
  // round 26: added by Security round 25 (findings.js approvePublicEntry): a named admin's reason for a public-entry declaration
  scan_public_entry_approvals: SECURITY,
  // round 27: added by Security round 26 (findings.js resetStaleApprovals): the same admin note, moved to the history on a reset
  scan_public_entry_approval_resets: SECURITY,
  scheduled_task_occurrences: 'the operator\'s scheduled task request, copied byte for byte as the run\'s provenance; the run itself starts through startRun, which runs the inbound guard',
  security_engagements: SECURITY, self_audit_findings: INTEL, self_model_snapshots: INTEL, self_narrative_events: INTEL, series: MEDIA, series_cast: MEDIA,
  sessions: 'legacy local mail sessions (titles), and a generated app template\'s own sessions table', site_deploys: 'site deploy notes the operator writes',
  skill_compositions: INTEL, slow_queries: SYSTEM, smk_code_proposals: INTEL, smk_convention_findings: SECURITY,
  sms_outbox: 'outbound texts a person approved; the body and number are stored sealed (sealField, keyed) and a text that still holds a placeholder is refused',
  strategy_sessions: INTEL, streaming_artifacts: 'stream key artifacts for the owner\'s streams', studio_jobs: MEDIA, subconscious_patterns: INTEL,
  support_idempotency: 'a hash of the action arguments (args_sha), no text',
  support_kb_docs: 'help articles the staff write', support_kb_fts: 'the full-text index of the help articles',
  swarm_contributions: INTEL, swarm_sessions: INTEL, synthesized_workflows: INTEL, thought_streams: INTEL, timeline_clips: MEDIA, timelines: MEDIA, trust_events: INTEL,
  verification_loops: INTEL, verification_steps: INTEL, vertiso_consolidations: INTEL, vertiso_memories: INTEL, weather_alerts: 'public weather alerts', weather_reports: 'public weather reports',
  workflow_runs: 'the operator\'s workflow runs; a bus-triggered run\'s prompt is a bus payload preview (fleet payloads carry only sealed text)',
  world_observations: 'public web observations the world pollers record', world_queries: 'the pollers\' own search queries', worlds: MEDIA, youtube_channels: CONTENT,
};
