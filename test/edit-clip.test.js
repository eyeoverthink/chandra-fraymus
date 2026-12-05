import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseEdit, checkSteps, buildTimeline, atempoChain, describeSteps } from '../server/media/looks/edit-plan.js';
import { planEdit, runEdit } from '../server/media/looks/edit-clip.js';

const plan = (t, d = 10) => { const p = parseEdit(t, d); const c = checkSteps({ steps: p.steps }, d); return { p, c, tl: c.ok ? buildTimeline(c.steps, d) : null }; };

test('words become steps by rules: times with decimals, minutes, "the end", factors', () => {
  assert.equal(plan('cut the first 3 seconds').tl.seconds, 7);
  assert.equal(plan('keep 2 to 6.5 and loop it twice').tl.seconds, 9);
  assert.deepEqual(plan('remove 0:02 to 0:04').tl.segments.map(s => [s.a, s.b]), [[0, 2], [4, 10]]);
  const end = plan('slow the end down');
  assert.equal(end.tl.seconds, 12.5); assert.match(end.p.notes[0], /last 2.5 s/);
  assert.match(plan('slow the end down', 50).p.notes[0], /last 4 s/); // "the end" of a long film is not its last quarter
  assert.equal(plan('tighten the opening by 2 seconds', 50).tl.segments[0].a, 2);
  assert.equal(plan('slow the last 2 seconds to quarter speed').tl.seconds, 16);
  assert.equal(plan('speed it up by 3x').tl.seconds, 3.333);
  assert.deepEqual(plan('make it vertical and mute it').c.steps.map(s => s.kind), ['crop', 'mute']);
  assert.equal(plan('play it backwards then fade in over 0.5 seconds').c.steps[1].in, 0.5);
  assert.match(describeSteps(plan('cut the first 3 seconds, slow the end down and fade out').c.steps), /keep 3 s to the end; slow to 0.5×.*fade out 1 s/);
});

test('impossible edits are refused with the reason', () => {
  assert.match(buildTimeline(checkSteps({ steps: [{ kind: 'trim', from: 12, to: 14 }] }, 10).steps, 10).error, /empty/);
  assert.match(buildTimeline([{ kind: 'cut', from: 0, to: null }], 10).error, /whole clip/);
  assert.equal(checkSteps({ steps: [{ kind: 'spin' }] }, 10).ok, false);
  assert.equal(atempoChain(0.25), 'atempo=0.5,atempo=0.5');
  assert.equal(atempoChain(3), 'atempo=2,atempo=1.5');
});

test('the model may not invent times, and an edit that needs eyes is refused', async () => {
  await assert.rejects(planEdit('keep only the part where she turns', 10, { ask: async () => { throw new Error('model must not be asked'); } }), /cannot see/);
  // a model answer whose numbers are not in the words is refused
  await assert.rejects(planEdit('tighten the opening a bit', 10, { ask: async () => JSON.stringify({ steps: [{ kind: 'trim', from: 1.7, to: null }] }) }), /not in the request/);
  const ok = await planEdit('lose 2 seconds off the opening', 10, { ask: async () => JSON.stringify({ steps: [{ kind: 'trim', from: 2, to: null }] }) });
  assert.equal(ok.how, 'model'); assert.equal(ok.steps[0].from, 2);
  // the side must match the words: seen live, the model cut 2 s off the END for "tighten the opening"
  await assert.rejects(planEdit('tidy up the opening, lose 2 seconds', 50, { ask: async () => JSON.stringify({ steps: [{ kind: 'trim', from: 0, to: 48 }] }) }), /words are about its start/);
  await assert.rejects(planEdit('make it pop', 10, { ask: async () => JSON.stringify({ refuse: 'no edit named' }) }), /no edit named/);
});

test('a real clip is edited and its length checked (ffmpeg)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'edit-'));
  const src = join(dir, 'src.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', src], { windowsHide: true });
  const a = await runEdit(src, plan('cut the first 2 seconds, slow the end down and fade out', 6).c.steps, join(dir, 'a.mp4'));
  assert.ok(Math.abs(a.seconds - a.planned) < 0.2, `${a.seconds} vs ${a.planned}`);
  assert.equal(a.planned, 5.5); assert.equal(a.measured.audio, true);
  const b = await runEdit(src, plan('play it backwards, make it vertical and mute it', 6).c.steps, join(dir, 'b.mp4'));
  assert.equal(b.measured.audio, false); assert.ok(b.measured.h > b.measured.w, `${b.measured.w}x${b.measured.h}`);
  const c = await runEdit(src, plan('keep 1 to 2.5 and loop it 3 times', 6).c.steps, join(dir, 'c.mp4'));
  assert.ok(Math.abs(c.seconds - 4.5) < 0.2, String(c.seconds));
});
