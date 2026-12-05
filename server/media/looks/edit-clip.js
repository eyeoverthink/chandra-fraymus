/**
 * looks.edit_clip: edit a shelf clip from plain words. The words become checked steps (edit-plan.js, rules first,
 * the pool model only for clauses the rules cannot read, and its numbers must be the person's), the steps become a
 * timeline, the timeline one ffmpeg filter graph. The result is measured before it is shelved: its length must be the
 * planned length (± one frame + 0.12 s), it must have picture, and sound unless the edit removed it.
 */
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { chatOllama } from '../../commerce/shared.js';
import { probe } from './convert.js';
import { parseEdit, editMessages, checkSteps, needsSeeing, buildTimeline, filterGraph, describeSteps } from './edit-plan.js';

export const LENGTH_SLACK = 0.12;

function ffmpeg(args, timeoutMs = 600_000) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const err = []; p.stderr.on('data', d => err.push(d));
    const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('error', e => { clearTimeout(t); reject(e); });
    p.on('close', code => { clearTimeout(t); code === 0 ? resolve() : reject(new Error(`ffmpeg exited ${code}: ${Buffer.concat(err).toString().trim().split('\n').slice(-3).join(' | ').slice(0, 400)}`)); });
  });
}

/**
 * Words → checked steps. {steps, how: 'rules'|'model', notes, fixes} or throws a 422 with the reason.
 * `ask` replaces the model call (tests).
 */
export async function planEdit(text, duration, { ask = null } = {}) {
  const fail = why => { throw Object.assign(new Error(why), { status: 422, code: 'edit_not_understood' }); };
  if (!String(text || '').trim()) fail('say what to change, e.g. "cut the first 3 seconds and fade out"');
  const parsed = parseEdit(text, duration);
  if (!parsed.unread.length) {
    const c = checkSteps({ steps: parsed.steps }, duration);
    if (!c.ok) fail(c.reason);
    return { steps: c.steps, how: 'rules', notes: parsed.notes, fixes: c.fixes };
  }
  const unread = parsed.unread.join('; ');
  if (needsSeeing(unread)) fail(`"${unread}" depends on what happens in the clip, which I cannot see yet; give the times instead (e.g. "keep 4 to 9 seconds")`);
  const raw = ask ? await ask(editMessages(text, duration))
    : await chatOllama(editMessages(text, duration), { format: 'json', temperature: 0.1, maxTokens: 500, priority: 'interactive', label: 'looks:edit-plan', timeoutMs: 60_000 });
  const c = checkSteps(raw, duration, { words: text });
  if (!c.ok) fail(`I could not turn "${unread}" into an edit: ${c.reason}`);
  return { steps: c.steps, how: 'model', notes: parsed.notes, fixes: c.fixes };
}

/** Run checked steps on a file. → {out, seconds, planned, timeline, measured}. Throws when the result is wrong. */
export async function runEdit(inPath, steps, outPath) {
  const info = await probe(inPath);
  const tl = buildTimeline(steps, info.seconds);
  if (tl.error) throw Object.assign(new Error(tl.error), { status: 422 });
  const { graph, vOut, aOut } = filterGraph(tl, { w: info.w, h: info.h, audio: info.audio });
  await ffmpeg(['-v', 'error', '-y', '-i', inPath, '-filter_complex', graph, '-map', vOut, ...(aOut ? ['-map', aOut, '-c:a', 'aac', '-b:a', '160k'] : ['-an']),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-movflags', '+faststart', outPath]);
  const got = await probe(outPath);
  const fps = 30, slack = LENGTH_SLACK + 1 / fps;
  const problems = [];
  if (Math.abs(got.seconds - tl.seconds) > slack) problems.push(`it is ${got.seconds.toFixed(2)} s long, the edit planned ${tl.seconds} s`);
  if (aOut && !got.audio) problems.push('the sound went missing');
  if (problems.length) throw new Error(`the edited clip failed its check: ${problems.join('; ')}`);
  // a centre crop does not know where the subject is: say how much of the frame it dropped
  const kept = (got.w * got.h) / (info.w * info.h);
  if (tl.crop && kept < 0.7) tl.fixes.push(`the ${tl.crop} crop keeps the middle ${Math.round(kept * 100)} % of the frame: words or people near the sides are cut off`);
  return { out: outPath, seconds: +got.seconds.toFixed(3), planned: tl.seconds, timeline: tl, measured: { w: got.w, h: got.h, audio: got.audio }, from: { seconds: +info.seconds.toFixed(3), w: info.w, h: info.h, audio: info.audio } };
}

export { describeSteps };
export const editOutPath = (dir) => join(dir, 'edited.mp4');
