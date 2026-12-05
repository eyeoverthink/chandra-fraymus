import test from 'node:test';
import assert from 'node:assert/strict';
import { skillGoal, startSkillMake, createSkillMakeTools } from '../server/intelligence/skill-make.js';

test('a need becomes a verifier goal for a pure, self-checked function; a vague need is refused', () => {
  const g = skillGoal('a tool that converts Roman numerals to integers.');
  assert.match(g, /^Write a small reusable JavaScript function that converts Roman numerals to integers\./);
  assert.match(g, /pure \(no network, no files/);
  assert.match(g, /ALL PASS/);
  assert.throws(() => startSkillMake({ need: 'x' }), /say what the tool should do/);
  const [make] = createSkillMakeTools();
  assert.equal(make.name, 'skill.make'); assert.ok(make.ownsReply);
});
