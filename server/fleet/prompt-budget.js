/**
 * Prompt budget — build an agent prompt that fits the context window of the machines that can actually take it.
 *
 * Why (2026-12-07, owned-routes trial 2): with this PC's Ollama down, every unrouted concierge run failed "no machine
 * could answer (local: fetch failed; kvm2: context 8192 tokens is smaller than the prompt (~8611))". The pool is right
 * to leave such a machine out (Ollama would silently drop the start of the prompt, i.e. the agent's rules), but the
 * runtime never shaped the prompt to the machines that were there. Pure: no database, no network.
 *
 * Budget = context × 0.9 − the reply's tokens. Tokens are estimated the way the pool does (CHARS_PER_TOKEN). When the
 * prompt is over budget, optional parts go in this fixed order, each step stopping as soon as the prompt fits:
 *
 *   1. extra context    — akashic, knowledge graph, lineage, self-model, consciousness, affect, intelligence, genome,
 *                          perspective, memory bridge, vertiso, agent roster, persona (one part at a time, in that order)
 *   2. memory           — the agent memory's "Most recent" entries, then the fleet memories matched on the agent's name,
 *                          then "About this task" entries from the last (least relevant) up, then facts, then glossary
 *   3. tools            — every description shortened (tool 100 chars, parameter 60), then tools that are not in the
 *                          selected set (extras attached with tools.load) dropped, last attached first
 *   4. older history    — messages before the latest user message clipped to 300 chars, then dropped oldest first
 *                          (an assistant tool call and its tool results go together), then tool results of the current
 *                          turn except the latest step clipped to 800 chars
 *
 * Never touched: the agent's own system rules and the run's closing instructions ('rules', tail), the latest user
 * message, anything after it except the clipping of step 4c, and the pairing of a tool call with its results.
 * Every removal is listed in `dropped`, so the run can record it.
 */
import { CHARS_PER_TOKEN } from '../intelligence/model-pool.js';

export const CONTEXT_SHARE = 0.9;
export const EXTRA_ORDER = ['akashic', 'graph', 'lineage', 'selfModel', 'consciousness', 'affect', 'intelligence', 'genome', 'perspective', 'bridge', 'vertiso', 'roster', 'persona'];
export const TRIM_ORDER = ['extra context', 'memory', 'tools', 'older history'];
const TOOL_DESC = 100, PARAM_DESC = 60, OLD_MSG = 300, TURN_TOOL = 800;

/** The token budget for a prompt on a machine with `ctx` tokens of context, leaving `maxTokens` for the reply. */
export const promptBudget = (ctx, maxTokens = 2048) => (ctx ? Math.max(512, Math.floor(ctx * CONTEXT_SHARE - maxTokens)) : null);

const clip = (s, n) => { s = String(s ?? ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const toolSchema = t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } });

/** Estimated prompt tokens: message text and tool calls, plus the tool schemas as the pool measures them. */
export function estimateTokens(messages, tools = []) {
  let chars = 0;
  for (const m of messages || []) {
    chars += String(m?.content || '').length;
    if (m?.tool_calls) chars += JSON.stringify(m.tool_calls).length;
  }
  if (tools?.length) chars += JSON.stringify(tools.map(toolSchema)).length;
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

/** Group history into units that are kept or dropped whole: an assistant tool call with the tool results that follow it. */
function units(list) {
  const out = [];
  for (const m of list) {
    if (m.role === 'tool' && out.length && out[out.length - 1].pair) out[out.length - 1].msgs.push(m);
    else out.push({ msgs: [m], pair: m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0 });
  }
  return out;
}

/** Split the agent memory block (agent-memory.js buildPromptContext) into its header, relevant lines and recent lines. */
function splitMemory(text) {
  const m = /^([\s\S]*?About this task \(\d+\):\n)([\s\S]*?)(?:\nMost recent \(\d+\):\n([\s\S]*?))?(\n--- End Memory ---[\s\S]*)$/.exec(text || '');
  if (!m) return null;
  return { head: m[1], relevant: m[2] ? m[2].split('\n') : [], recent: m[3] ? m[3].split('\n') : [], end: m[4] };
}
const joinMemory = mem => (mem.relevant.length || mem.recent.length)
  ? `${mem.head}${mem.relevant.join('\n')}${mem.recent.length ? `\nMost recent (${mem.recent.length}):\n${mem.recent.join('\n')}` : ''}${mem.end}`
  : '';

/**
 * @param parts    [{ id, text }] the system prompt in order; 'rules' is never dropped. Known ids: rules, roster, vertiso,
 *                 genome, intelligence, bridge, memory.fleet, memory.agent, memory.facts, memory.glossary, akashic,
 *                 perspective, consciousness, selfModel, lineage, graph.
 * @param tail     text appended to the system prompt, never dropped (emotion note, tool instructions)
 * @param history  messages after the system prompt
 * @param tools    tool definitions offered ({ name, description, parameters })
 * @param selected names of the tools the run selected (kept in step 3); others may be dropped
 * @param budgetTokens  the budget; null or 0 means no budget (returned unchanged)
 * @returns { messages, tools, beforeTokens, afterTokens, budgetTokens, trimmed, overBudget, dropped: [string] }
 */
export function fitPrompt({ parts, tail = '', history = [], tools = [], selected = null, budgetTokens = null }) {
  let ps = parts.map(p => ({ ...p })), ts = tools.slice(), hist = history.map(m => ({ ...m }));
  const dropped = [];
  const build = () => [{ role: 'system', content: ps.map(p => p.text || '').join('') + tail }, ...hist];
  const size = () => estimateTokens(build(), ts);
  const beforeTokens = size();
  const done = () => size() <= budgetTokens;
  const result = () => {
    const afterTokens = size();
    return { messages: build(), tools: ts, beforeTokens, afterTokens, budgetTokens, trimmed: dropped.length > 0, overBudget: !!budgetTokens && afterTokens > budgetTokens, dropped };
  };
  if (!budgetTokens || done()) return result();

  // 1. extra context, one part at a time
  for (const id of EXTRA_ORDER) {
    const p = ps.find(x => x.id === id);
    if (!p?.text) continue;
    p.text = ''; dropped.push(id);
    if (done()) return result();
  }

  // 2. memory: recent first, then the name-matched fleet memories, then relevant from the least relevant up, then facts, glossary
  const am = ps.find(x => x.id === 'memory.agent');
  const mem = am?.text ? splitMemory(am.text) : null;
  if (mem?.recent.length) {
    dropped.push(`memory.recent (${mem.recent.length})`); mem.recent = []; am.text = joinMemory(mem);
    if (done()) return result();
  }
  const fleetMem = ps.find(x => x.id === 'memory.fleet');
  if (fleetMem?.text) { fleetMem.text = ''; dropped.push('memory.fleet'); if (done()) return result(); }
  if (mem?.relevant.length) {
    const total = mem.relevant.length;
    while (mem.relevant.length) {
      mem.relevant.pop(); am.text = joinMemory(mem);
      if (done()) { dropped.push(`memory.relevant (${total - mem.relevant.length} of ${total})`); return result(); }
    }
    dropped.push(`memory.relevant (${total} of ${total})`);
  } else if (am?.text && !mem) { am.text = ''; dropped.push('memory.agent'); if (done()) return result(); }
  for (const id of ['memory.facts', 'memory.glossary']) {
    const p = ps.find(x => x.id === id);
    if (!p?.text) continue;
    p.text = ''; dropped.push(id);
    if (done()) return result();
  }

  // 3. tools: shorter descriptions, then drop what the run did not select
  if (ts.length) {
    ts = ts.map(t => {
      const props = t.parameters?.properties;
      const shortProps = props && typeof props === 'object'
        ? Object.fromEntries(Object.entries(props).map(([k, v]) => [k, v && typeof v === 'object' && typeof v.description === 'string' ? { ...v, description: clip(v.description, PARAM_DESC) } : v]))
        : props;
      return { ...t, description: clip(t.description, TOOL_DESC), ...(props ? { parameters: { ...t.parameters, properties: shortProps } } : {}) };
    });
    dropped.push('tools.descriptions_shortened');
    if (done()) return result();
    if (selected) {
      for (let i = ts.length - 1; i >= 0; i--) {
        if (selected.has(ts[i].name)) continue;
        dropped.push(`tool:${ts[i].name}`); ts.splice(i, 1);
        if (done()) return result();
      }
    }
  }

  // 4. older history: clip, then drop oldest units; then clip the current turn's earlier tool results
  let lastUser = -1;
  for (let i = hist.length - 1; i >= 0; i--) if (hist[i].role === 'user') { lastUser = i; break; }
  let older = lastUser > 0 ? hist.slice(0, lastUser) : [];
  const turn = lastUser >= 0 ? hist.slice(lastUser) : hist.slice();
  if (older.length) {
    let clipped = 0;
    older = older.map(m => { const c = String(m.content || ''); if (c.length > OLD_MSG) { clipped++; return { ...m, content: clip(c, OLD_MSG) }; } return m; });
    hist = [...older, ...turn];
    if (clipped) { dropped.push(`history.clipped (${clipped})`); if (done()) return result(); }
    const us = units(older);
    let gone = 0;
    while (us.length) {
      gone += us.shift().msgs.length;
      hist = [...us.flatMap(u => u.msgs), ...turn];
      if (done()) break;
    }
    dropped.push(`history.dropped (${gone} of ${older.length} older messages)`);
    if (done()) return result();
  }
  const tu = units(turn);
  let clippedTurn = 0;
  for (let i = 0; i < tu.length - 1; i++) {
    tu[i].msgs = tu[i].msgs.map(m => {
      if (m.role !== 'tool' || String(m.content || '').length <= TURN_TOOL) return m;
      clippedTurn++; return { ...m, content: clip(m.content, TURN_TOOL) };
    });
  }
  if (clippedTurn) {
    hist = [...hist.slice(0, hist.length - turn.length), ...tu.flatMap(u => u.msgs)];
    dropped.push(`turn.tool_results_clipped (${clippedTurn})`);
  }
  return result();
}
