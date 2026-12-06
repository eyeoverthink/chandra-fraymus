// Swarm agents are chosen by what the task is about (2026-12-05: a filming question went to three monitoring agents).
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectAgents } from '../server/intelligence/swarm.js';

const agents = [
  { id: 'connectivity-monitor-v1', name: 'Connectivity Monitor', description: 'Watches connectivity; names the two biggest risks to each member of the mesh' },
  { id: 'cognitive-integrator-v1', name: 'Cognitive Integrator', description: 'Integrates cognition streams for every member' },
  { id: 'video_director', name: 'Video Director', role: 'Directs films', description: 'Plans shots, camera moves and takes for films' },
  { id: 'director', name: 'Director', role: 'Creative director', description: 'Directs creative work, filming and cast' },
  { id: 'old-film-bot', name: 'Old Film Bot', description: 'Filming camera takes' },
  { id: 'fraymus_prime', name: 'Fraymus Prime', description: 'General reasoning' },
  { id: 'concierge', name: 'Concierge', description: 'Answers anything' },
];

test('a filming question goes to the agents about filming, not to ones that share filler words', () => {
  const picked = selectAgents('Name two risks of filming a cast member from a camera take', 3, {
    agents, forged: new Set(['connectivity-monitor-v1', 'cognitive-integrator-v1', 'old-film-bot']), retired: id => id === 'old-film-bot',
  }).map(a => a.id);
  assert.ok(picked.includes('video_director'), picked.join());
  assert.ok(picked.includes('director'), picked.join());
  assert.ok(!picked.includes('connectivity-monitor-v1') && !picked.includes('cognitive-integrator-v1'), picked.join());
  assert.ok(!picked.includes('old-film-bot'), 'a retired agent is never picked');
  assert.equal(picked.length, 3);
  assert.equal(picked[2], 'fraymus_prime', 'an empty place goes to a general hand-written agent');
});

test('a task that matches nobody gets general agents, not the first in the list', () => {
  const picked = selectAgents('qwzx plorb', 2, { agents, forged: new Set(), retired: () => false }).map(a => a.id);
  assert.deepEqual(picked, ['fraymus_prime', 'concierge']);
});

test('by meaning: a stand-in embedding ties "filming" to a video maker that shares no word with it', async () => {
  const { selectAgentsByMeaning } = await import('../server/intelligence/swarm.js');
  // a toy embedding: one axis for film/video/camera meaning, one for networks, one for everything else
  const vec = t => { const s = t.toLowerCase(); return [/(film|video|camera|shot)/.test(s) ? 1 : 0, /(mesh|connect|network)/.test(s) ? 1 : 0, 0.2]; };
  const embed = async texts => texts.map(vec);
  const pool = [
    { id: 'connectivity-monitor-v1', name: 'Connectivity Monitor', description: 'Watches the mesh network' },
    { id: 'video_director', name: 'Video Director', role: 'Short-form video maker', description: 'Renders compositions to MP4' },
    { id: 'concierge', name: 'Concierge', description: 'Answers anything' },
  ];
  const picked = await selectAgentsByMeaning('Name two risks of filming a cast member from a camera take', 1, { agents: pool, embed, retired: () => false });
  assert.equal(picked[0].id, 'video_director');
  // no embedding model: the word rule decides
  const fallback = await selectAgentsByMeaning('qwzx plorb', 1, { agents: [...pool, { id: 'fraymus_prime', name: 'Fraymus Prime' }], embed: null, retired: () => false });
  assert.equal(fallback[0].id, 'fraymus_prime');
});

test('strategy turns the names its analysis uses into agent ids', async () => {
  const { resolveAgentId } = await import('../server/intelligence/strategy.js');
  const ag = [{ id: 'cantor', name: 'Cantor' }, { id: 'video_director', name: 'Video Director' }, { id: 'fraymus_prime', name: 'Fraymus Prime' }];
  assert.equal(resolveAgentId('Cantor', ag), 'cantor');
  assert.equal(resolveAgentId('Video Director', ag), 'video_director');
  assert.equal(resolveAgentId('fraymus-prime', ag), 'fraymus_prime');
  assert.equal(resolveAgentId('Nobody', ag), 'fraymus_prime');
});

test('fan-out tools are the ones that start groups of agents', async () => {
  const { FANOUT_TOOLS } = await import('../server/fleet/runtime.js');
  for (const t of ['swarm_initiate', 'cipher_run', 'arena_challenge', 'strategy_execute', 'delegate_to_agent']) assert.ok(FANOUT_TOOLS.has(t), t);
  assert.ok(!FANOUT_TOOLS.has('swarm_status'), 'reading a swarm is not starting one');
});
