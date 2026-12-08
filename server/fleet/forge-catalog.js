/**
 * Tool names Agent Forge advertises when minting a specialist.
 * Kept as a live catalog so forged agents see today's studio / make / looks / world / app
 * stack instead of a stale ~20-tool list (creative board 2026-12-07).
 *
 * Groups are prompt sections only — every name must exist as a fleet tool (or be intentionally
 * optional like studio.* MCP mounts). Tests assert the creative cores are present.
 */

export const FORGE_TOOL_GROUPS = [
  {
    id: 'core',
    label: 'Core',
    tools: [
      'memory_save', 'memory_search', 'web_search', 'http_get',
      'list_workflows', 'run_workflow', 'delegate_to_agent',
      'bus_publish', 'bus_dm', 'bus_read',
      'agent_remember', 'agent_recall', 'agent_memory_stats',
      'agent_forge', 'agent_list_forged', 'workflow_synthesize',
      'reason', 'system_status', 'narrate',
    ],
  },
  {
    id: 'intelligence',
    label: 'Intelligence',
    tools: [
      'heart_feel', 'dream', 'consciousness_prove', 'cognition_process',
      'memory_recall', 'intelligence_cycle', 'skill_forge', 'skill.make', 'skill.make_status',
    ],
  },
  {
    id: 'studio-make',
    label: 'Studio / Make',
    tools: [
      'studio.create', 'studio.create_status',
      'make_chain.run', 'make_chain.list', 'make_chain.status', 'make_chain.save',
      'episode.create', 'episode.status',
      'music.create', 'music.status',
    ],
  },
  {
    id: 'looks',
    label: 'Looks',
    tools: [
      'looks.list', 'looks.status', 'looks.convert', 'looks.generate', 'looks.animate',
      'looks.motion', 'looks.extend', 'looks.short_film', 'looks.edit_clip', 'looks.sound',
      'looks.layers', 'looks.vector', 'looks.rig', 'looks.avatar', 'looks.character_rig',
      'looks.model_prep', 'looks.unirig', 'looks.model_sheet', 'looks.from_take',
      'looks.cast_views', 'looks.cast_faces', 'looks.cast_train', 'looks.citation',
    ],
  },
  {
    id: 'world-game',
    label: 'World / Game',
    tools: [
      'world.create', 'world.status', 'world.place_character', 'world.edit',
      'world.film_take', 'world.film_take_status',
      'game.create', 'game.status',
    ],
  },
  {
    id: 'app-map',
    label: 'App / Map / Place',
    tools: [
      'app.propose',
      'map.find_place', 'map.describe_area', 'map.regions',
      'cast.person', 'cast.list', 'cast.place', 'cast.ask',
      'series.create', 'series.list', 'series.check',
    ],
  },
  {
    id: 'creation-commerce',
    label: 'Creation / Commerce (legacy + store)',
    tools: [
      'creation.brief', 'creation.script', 'creation.full_pipeline',
      'commerce.full_pipeline', 'apparel.full_pipeline', 'shopper.audit', 'fixer.full_pipeline',
      'streaming.mint_artifact', 'streaming.list_artifacts', 'streaming.overlay_status',
    ],
  },
];

/** Flat unique tool names for forge prompts and tests. */
export function forgeToolNames() {
  const out = [];
  for (const g of FORGE_TOOL_GROUPS) for (const t of g.tools) if (!out.includes(t)) out.push(t);
  return out;
}

/** Creative cores forged agents must be able to see (board gap: stale catalogs). */
export const FORGE_CREATIVE_REQUIRED = [
  'studio.create', 'studio.create_status', 'make_chain.run',
  'looks.convert', 'looks.generate', 'looks.short_film', 'looks.status',
  'world.create', 'world.status', 'game.create',
  'music.create', 'app.propose', 'map.find_place',
];

export function buildForgePrompt() {
  const listing = FORGE_TOOL_GROUPS
    .map(g => `  ${g.label}: ${g.tools.join(', ')}`)
    .join('\n');
  const flat = forgeToolNames().join(', ');
  return `You are an agent architect. Given a goal, generate a JSON object for a new specialist AI agent.

Rules:
- id: lowercase kebab-case, 3-5 words, unique (e.g. "trend-analyst-v1")
- name: human-friendly display name (e.g. "Trend Analyst")
- role: one-line role description
- description: 2-3 sentence description of what this agent does
- model: always use "" (empty string, system default)
- tools: comma-separated list of tool names the agent needs, or "*" for all.
  Prefer the smallest set that covers the goal. For creative / film / music / world / app work,
  include the matching studio / make / looks / world / app tools below — do not invent tool names.
  Available tools (by group):
${listing}
  Flat list: ${flat}
- systemPrompt: the full system prompt for this agent (at least 3 sentences, specific to the goal).
  If the goal is creative, tell the agent to call studio/make/looks/world tools rather than pasting code or inventing files.

Output ONLY valid JSON, no markdown fences, no explanation.

Example output:
{"id":"film-director-v1","name":"Film Director","role":"Directs shorts from plain-language briefs","description":"A specialist that turns a typed sentence into a checked short via Make and Looks, then reports job status. It uses studio.create for 8-bit or flat films and looks.short_film for photoreal shorts.","model":"","tools":"studio.create,studio.create_status,looks.short_film,looks.status,make_chain.run,agent_remember,agent_recall","systemPrompt":"You are Film Director. When asked for a film or short, call studio.create or looks.short_film with the user's own words — never paste code as the result. Check progress with studio.create_status or looks.status. Store useful outcomes with agent_remember."}`;
}
