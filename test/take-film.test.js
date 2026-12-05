import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR, REAL_DATA_DIR } from '../server/config.js';
import { isTake, takeSite, activeSpan, createTakeFilmTools } from '../server/media/take-film.js';
import { isTakeFile } from '../server/fraymus-os/attachments.js';
import { checkTake } from '../server/media/take-render.js';

// a real take Vaughn recorded in Union Square on 2026-12-05 (18.7 s, still for 1.5 s at the start and 1.4 s at the end)
const TAKE = JSON.parse(readFileSync(new URL('./fixtures/take-union-square.json', import.meta.url), 'utf8'));

test('a take is recognised, its world read from its page, and its still ends trimmed', () => {
  assert.ok(isTake(TAKE));
  assert.ok(!isTake({ kind: 'something-else', frames: [] }));
  assert.equal(takeSite(TAKE), 'union-square-cb5c13');
  assert.equal(takeSite({ page: '/sites/../etc/' }), null);
  const { take } = checkTake(TAKE);
  const s = activeSpan(take);
  assert.equal(s.still, false);
  assert.ok(s.start > 0.9 && s.start < 1.2, `starts just before the first turn (1.55 s): ${s.start}`);
  assert.ok(s.start + s.seconds > 17.3 && s.start + s.seconds < 17.9, `ends just after the walker stopped (17.33 s): ${s.start + s.seconds}`);
  const still = activeSpan({ frames: [[0, 1, 1, 1, 0, 0], [1, 1, 1, 1, 0, 0], [2, 1, 1, 1, 0, 0]] });
  assert.equal(still.still, true);
});

test('an attached take is described to the agent as a camera path with the tool that films it', () => {
  assert.notEqual(DATA_DIR, REAL_DATA_DIR);
  const dir = join(DATA_DIR, `take-film-${Date.now()}`); mkdirSync(dir, { recursive: true });
  const path = join(dir, 'take.json'); writeFileSync(path, JSON.stringify(TAKE));
  const other = join(dir, 'other.json'); writeFileSync(other, JSON.stringify({ kind: 'notes', text: 'hi' }));
  assert.equal(isTakeFile({ kind: 'text', name: 'take-2026.json', path }), true);
  assert.equal(isTakeFile({ kind: 'text', name: 'notes.json', path: other }), false);
  assert.equal(isTakeFile({ kind: 'text', name: 'take.txt', path }), false, 'only .json files are looked at');
  const tool = createTakeFilmTools().find(t => t.name === 'world.film_take');
  assert.ok(tool.ownsReply);
  assert.match(tool.description, /camera take/);
  assert.deepEqual(tool.parameters.required, ['attachment', 'prompt']);
});
