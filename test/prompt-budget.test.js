// The agent prompt is fitted to the largest window among the machines that can take it (2026-12-07: ~8,611 tokens
// against kvm2's 8,192 failed every unrouted run while this PC was down). Pure: prompt-budget.js only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fitPrompt, estimateTokens, promptBudget, EXTRA_ORDER } from '../server/fleet/prompt-budget.js';
import { CHARS_PER_TOKEN } from '../server/intelligence/model-pool.js';

const chars = tokens => 'x'.repeat(Math.round(tokens * CHARS_PER_TOKEN));
const memBlock = (relevant, recent) => `\n--- Agent Memory (${relevant + recent} entries) ---\nAbout this task (${relevant}):\n${Array.from({ length: relevant }, (_, i) => `- [fact] rel${i}: ${chars(60)}`).join('\n')}\nMost recent (${recent}):\n${Array.from({ length: recent }, (_, i) => `- [outcome] rec${i}: ${chars(60)}`).join('\n')}\n--- End Memory ---\n`;

function bigPrompt() {
  const parts = [
    { id: 'rules', text: 'RULES: you are the concierge. ' + chars(300) },
    { id: 'memory.fleet', text: `\n\nRelevant memories:\n- ${chars(300)}` },
    { id: 'roster', text: `\n\nAvailable agents:\n${chars(700)}` },
    { id: 'vertiso', text: `\n\nVertiso: ${chars(300)}` },
    { id: 'genome', text: '' },
    { id: 'intelligence', text: `\n\nIntelligence: ${chars(150)}` },
    { id: 'bridge', text: `\n\nBridge: ${chars(300)}` },
    { id: 'memory.agent', text: memBlock(6, 6) },
    { id: 'memory.facts', text: `\n--- Known facts ---\n${chars(200)}\n--- End facts ---\n` },
    { id: 'memory.glossary', text: `\n\nWhat Vaughn's words mean: ${chars(100)}` },
    { id: 'akashic', text: `\n\nAkashic: ${chars(400)}` },
    { id: 'perspective', text: '' },
    { id: 'consciousness', text: `\n\nConsciousness: ${chars(120)}` },
    { id: 'selfModel', text: `\n\nSelf: ${chars(150)}` },
    { id: 'lineage', text: `\n\nLineage: ${chars(100)}` },
    { id: 'graph', text: `\n\nGraph: ${chars(250)}` },
  ];
  const tool = (name, d) => ({ name, description: `${name} ${chars(d)}`, parameters: { type: 'object', properties: { q: { type: 'string', description: chars(14) } } } });
  const tools = [...Array.from({ length: 20 }, (_, i) => tool(`sel.${i}`, 22)), tool("tools.search", 22), tool("tools.load", 22), tool("extra.a", 22), tool("extra.b", 22)];
  const selected = new Set([...tools.slice(0, 22).map(t => t.name)]);
  const history = [];
  for (let i = 0; i < 6; i++) {
    history.push({ role: 'user', content: `old question ${i} ${chars(60)}` });
    history.push({ role: 'assistant', content: '', tool_calls: [{ id: `c${i}`, function: { name: 'sel.1', arguments: { q: 'a' } } }] });
    history.push({ role: 'tool', tool_call_id: `c${i}`, name: 'sel.1', content: `{"result":"${chars(380)}"}` });
    history.push({ role: 'assistant', content: `old answer ${i} ${chars(60)}` });
  }
  history.push({ role: 'user', content: 'LATEST: what is 2 + 2?' });
  history.push({ role: 'assistant', content: '', tool_calls: [{ id: 'now1', function: { name: 'sel.2', arguments: { q: 'b' } } }] });
  history.push({ role: 'tool', tool_call_id: 'now1', name: 'sel.2', content: `{"result":"${chars(300)}"}` });
  return { parts, tail: '\n\nTools: TAIL-INSTRUCTIONS', history, tools, selected };
}

test('a prompt of ~9k tokens against an 8,192 window is trimmed under budget, in order, keeping rules, the latest question and tool pairs', () => {
  const p = bigPrompt();
  const before = estimateTokens([{ role: 'system', content: p.parts.map(x => x.text).join('') + p.tail }, ...p.history], p.tools);
  assert.ok(before > 8611 && before < 10_000, `the test prompt is ~9k tokens (${before})`);
  const budget = promptBudget(8192, 2048);
  assert.equal(budget, Math.floor(8192 * 0.9 - 2048));
  const fit = fitPrompt({ ...p, budgetTokens: budget });
  assert.equal(fit.beforeTokens, before);
  assert.ok(fit.afterTokens <= budget, `fits: ${fit.afterTokens} <= ${budget}`);
  assert.equal(fit.overBudget, false);
  assert.equal(fit.trimmed, true);

  // the documented order: every extra-context part first (in EXTRA_ORDER), then memory, then tools, then history
  const extras = fit.dropped.filter(d => EXTRA_ORDER.includes(d));
  assert.deepEqual(extras, EXTRA_ORDER.filter(id => p.parts.find(x => x.id === id)?.text), 'all non-empty extras, in order');
  const stage = d => EXTRA_ORDER.includes(d) ? 1 : d.startsWith('memory') ? 2 : d.startsWith('tool') ? 3 : 4;
  const stages = fit.dropped.map(stage);
  assert.deepEqual(stages, [...stages].sort((a, b) => a - b), `stages never go back: ${fit.dropped.join(', ')}`);
  assert.ok(fit.dropped.indexOf('memory.recent (6)') < fit.dropped.indexOf('memory.fleet'), 'recent memories go before anything relevant');
  assert.ok(fit.dropped.includes('tools.descriptions_shortened'));
  assert.ok(fit.dropped.some(d => d.startsWith('history.')), `it took history trimming to fit: ${fit.dropped.join(', ')} (${before})`);

  const sys = fit.messages[0];
  assert.equal(sys.role, 'system');
  assert.match(sys.content, /^RULES: you are the concierge/, 'the agent rules are intact');
  assert.ok(sys.content.endsWith('TAIL-INSTRUCTIONS'), 'the closing tool instructions are intact');
  assert.doesNotMatch(sys.content, /Akashic|Graph:|Lineage/);
  // the latest user message and everything after it are untouched
  const lastUserAt = fit.messages.map(m => m.role).lastIndexOf('user');
  assert.equal(fit.messages[lastUserAt].content, 'LATEST: what is 2 + 2?');
  assert.deepEqual(fit.messages.slice(lastUserAt), p.history.slice(-3));
  // every tool result still follows its call, every call keeps its results
  const msgs = fit.messages;
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].role === 'tool') {
      let j = i - 1; while (j >= 0 && msgs[j].role === 'tool') j--;
      assert.ok(msgs[j]?.tool_calls?.some(c => c.id === msgs[i].tool_call_id), `tool result ${msgs[i].tool_call_id} has its call`);
    }
    if (msgs[i].tool_calls?.length) assert.equal(msgs[i + 1]?.role, 'tool', 'a call keeps its result');
  }
  // the selected tools stay; only the extras attached outside the selection are dropped
  for (const n of p.selected) assert.ok(fit.tools.some(t => t.name === n), `${n} kept`);
  assert.ok(fit.tools.every(t => t.description.length <= 100));
});

test('a smaller overrun stops at the first step that makes it fit, and the record says only that', () => {
  const p = bigPrompt();
  const before = estimateTokens([{ role: 'system', content: p.parts.map(x => x.text).join('') + p.tail }, ...p.history], p.tools);
  const fit = fitPrompt({ ...p, budgetTokens: before - 50 });
  assert.deepEqual(fit.dropped, ['akashic'], 'dropping the akashic block was enough');
  assert.ok(fit.afterTokens <= before - 50);
  assert.equal(fit.messages.length, p.history.length + 1);
  assert.equal(fit.tools.length, p.tools.length);
});

test('a prompt that fits, or no known window, is returned unchanged', () => {
  const p = bigPrompt();
  for (const budgetTokens of [100_000, null]) {
    const fit = fitPrompt({ ...p, budgetTokens });
    assert.equal(fit.trimmed, false); assert.deepEqual(fit.dropped, []);
    assert.equal(fit.messages[0].content, p.parts.map(x => x.text).join('') + p.tail);
    assert.deepEqual(fit.messages.slice(1), p.history);
    assert.deepEqual(fit.tools, p.tools);
  }
  assert.equal(promptBudget(null), null, 'no fixed window: no budget');
});

test('a prompt that cannot fit even after every step is marked over budget, its core still whole', () => {
  const p = bigPrompt();
  const fit = fitPrompt({ ...p, budgetTokens: 600 });
  assert.equal(fit.overBudget, true);
  assert.match(fit.messages[0].content, /^RULES/);
  assert.equal(fit.messages.find(m => m.role === 'user').content, 'LATEST: what is 2 + 2?', 'every older message is gone, the latest stays');
  assert.ok(fit.dropped.some(d => /^history\.dropped \(24 of 24/.test(d)));
});
