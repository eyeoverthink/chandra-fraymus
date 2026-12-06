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
