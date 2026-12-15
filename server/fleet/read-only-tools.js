/**
 * The tools that are DECLARED read-only (round-11 audit 2026-12-08, D5).
 *
 * Approval is an allowlist (fleet/tool-select.js needsApproval): a tool runs without a person only when it declares
 * `readOnly: true` or `effect: 'read'`. This file is that declaration for the shared registry, by exact name, one
 * reviewed entry per tool: there is no rule such as "every name starting with get". A name is here only when the tool
 * reads and changes nothing, in Chandra or outside it: list / get / search / recall / status / verify / decode, a
 * public GET search, a read inside the allowed roots. Left out on purpose, even when the name sounds harmless:
 *   - a tool with a mode that writes or triggers (hive_status register / sync / digest, sensory_bridge_status inject,
 *     self_audit_status run, self_narrative_status generate, knowledge_graph_query consolidate, model_forge, lineage_chart,
 *     perspective_lens set, security.engagement);
 *   - a tool that records, stores, generates, renders, runs a model job or makes a file (image_*, video_*, tts_speak, looks.*,
 *     cartoon.*, studio.*, hermes.*, creation.*, repurpose.run, analytics.generate_insights, calendar.suggest ...);
 *   - a tool that sends or reaches a person (bus_publish, bus_dm, cast.ask, delegate_to_agent), starts work
 *     (strategy_execute, chain_run, swarm_initiate, rea_run) or signs with the system identity (fraymus.identity.sign).
 * MCP tools are declared at import (mcp/client.js, `safeTools`), forged skills in intelligence/skill-forge.js, REA tools in
 * rea/rea-tools.js, and the two discovery built-ins in fleet/runtime.js: none of them is listed here.
 *
 * The second check stays in needsApproval: a tool in this list whose name, description or parameters read as a write
 * or an outbound send still asks.
 */
const NAMES = `
memory_search web_search list_workflows reason
consciousness_gate_status habituation_status working_memory_status metacognitive_status adaptive_strategy_status self_model_status
predictive_processing_status active_inference_status cipher_status memory_recall agi_progress system_status observatory_report
bus_read agent_recall agent_memory_stats agent_list_forged verify_list nudp_decode nudp_node_status
image_info comfyui_status media_list video_info ffmpeg_status video_list tts_voices tts_status tts_list stt_status stt_list ocr_status ocr_list
carbon_decode carbon_list_checkpoints goal_list debate_list model_stats
perspective_brief perspective_status perspective_plasmid_list arena_list arena_stats arena_session swarm_status swarm_list strategy_list
trust_query trust_recommend subconscious_context subconscious_introspect ouroboros_status chain_list
bridge_list bridge_read bridge_search replay_policy replay_list_worlds akashic_query akashic_summary
cross_tab_visits cross_tab_stats cross_tab_clusters cross_tab_context nexus_feed nexus_stats re.build_gate_lookup fact_lookup
fraymus.identity.verify fraymus.mesh.verify fraymus.presence.status fraymus.hermes.skills fraymus.motor.status fraymus.openclaw.actions
fraymus.control.status fraymus.schema.get fraymus.schema.list fraymus.workflow.list fraymus.heart.mood fraymus.ledger.verify fraymus.ledger.recent
fraymus.dreamer.list fraymus.remembered.read fraymus.remembered.list fraymus.remembered.verify fraymus.remembered.stats fraymus.cognition.status
fraymus.ep3.status fraymus.transcoder4d.detect fraymus.canary.status fraymus.stream_canary.stats fraymus.ollama_sanitizer.stats
vertiso.recall vertiso.recall_global vertiso.stats rsi.genome rsi.history rsi.status
youtube.search_outliers youtube.board youtube.board_stats youtube.channels_report commerce.check_claims
streaming.verify_artifact streaming.list_artifacts streaming.overlay_status
distribution.platforms distribution.calendar distribution.runs distribution.stats
analytics.overview analytics.top_performers analytics.by_topic analytics.insights
commerce.revenue_summary commerce.revenue_by_topic commerce.get_decisions calendar.list calendar.stats ab.list_experiments ab.get_results
trends.list trends.stats audience.list_segments audience.get_segment audience.stats repurpose.templates repurpose.jobs repurpose.stats
chain.status chain.document chain.list_runs chain.review_status
studio.create_status make_chain.list make_chain.status world.status world.film_take_status skill.make_status game.status music.status episode.status
fraynix.status fraynix.verify fraynix.recall videostudio.recipes videostudio.job_status videostudio.brain_search videostudio.brain_consult
nomad.library_books nomad.library_search nomad.library_read kolibri.lesson_search kolibri.lesson_read map.find_place map.describe_area map.regions
weather.now traffic.status receipts.status looks.list looks.status looks.deliver_status looks.face_check cartoon.status
email.status email.inbox email.search email.read email.drafts social.status social.read cast.list cast.person world.observations
series.list series.cast_list series.cast_questions series.check dreams.status band.templates band.list band.record routes.status
attachment.read support.kb_search support.answer
`.split(/\s+/).filter(Boolean);

export const READ_ONLY_TOOLS = Object.freeze(new Set(NAMES));

/** The shared registry's tools with their read-only declaration applied (a copy; the input is not changed). An MCP tool is
 *  never declared here (its own server and the admin's `safeTools` decide), and a tool the registry already labels as asking
 *  keeps asking. */
export function declareReadOnly(tools) {
  return (tools || []).map(t => {
    if (!t || t.readOnly === true || !READ_ONLY_TOOLS.has(t.name)) return t;
    if (String(t.group || '').toLowerCase().startsWith('mcp:')) return t;
    if (t.risk === 'approval' || t.risk === 'approval_required' || t.safety === 'approval_required') return t;
    return { ...t, readOnly: true };
  });
}
