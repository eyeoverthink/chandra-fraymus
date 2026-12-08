/**
 * Planning a realistic short film (pure, tested): the writer's prompt and the checks on its shot list.
 * A shot = a still picture to paint (subject, place, light, framing) + what moves in it + how many seconds.
 * Why: Make draws stylised films only; asked for "a real photograph of a city street at dusk, cinematic", the agent had
 * no maker for a realistic film (2026-12-05). Dan Kieft's method (outline §13): storyboard stills first, then motion.
 */
import { cleanSubject } from './recipes.js';

export const SHOT_MIN = 2, SHOT_MAX = 5, FILM_MIN = 6, FILM_MAX = 60;

/** How many shots a film of `seconds` wants: about one every 4 s, at least 2, at most 12. */
export const shotCount = seconds => Math.max(2, Math.min(12, Math.round(seconds / 4)));

export function shotMessages(request, seconds, { cast = [], feedback = '' } = {}) {
  const n = shotCount(seconds);
  const castLine = cast.length ? `\nCAST (use these exact descriptions whenever they appear): ${cast.map(c => c.description).join(' | ')}` : '';
  return [
    { role: 'system', content: `You plan short realistic films as a list of shots. Each shot is one photograph that will be painted and then brought to life for a few seconds. Answer with ONE JSON object:
{"title": "...", "shots": [{"picture": "...", "motion": "...", "seconds": 2-5, "continues": false}]}
Rules:
- Exactly ${n} shots, whose seconds add up to about ${seconds}.
- "picture": 12-60 words describing ONE photograph: who or what is in it, the place, the light and time of day, and the framing (wide shot / medium shot / close-up). Realistic, like a film still. No text, captions or logos in the picture.
- "motion": 4-30 words: what moves in that photograph (people, weather, water, traffic) and whether the camera holds still or moves slowly. One simple action per shot.
- The shots tell one small story in order; the same people look the same in every shot (repeat their description).
- "continues": true when a shot carries on the same moment from the shot before it — same place, same action, no jump in time (one longer take split in two). The first shot never continues.
- Never name films, brands, celebrities or franchise characters.` },
    { role: 'user', content: `The film: ${request}\nLength: about ${seconds} seconds.${castLine}${feedback ? `\n\nYour previous plan was refused: ${feedback}\nWrite it again.` : ''}` },
  ];
}

const words = s => String(s || '').trim().split(/\s+/).filter(Boolean).length;

/** The writer's JSON, checked. Returns {plan, problems}; a plan is usable only when problems is empty. */
export function checkShots(raw, seconds) {
  let o;
  try { o = typeof raw === 'string' ? JSON.parse(raw.replace(/^```(json)?|```$/g, '').trim()) : raw; } catch (_) { return { plan: null, problems: ['the answer was not JSON'] }; }
  const shots = Array.isArray(o?.shots) ? o.shots : [];
  const problems = [], n = shotCount(seconds), replaced = new Set();
  if (shots.length < Math.max(2, n - 1) || shots.length > n + 1) problems.push(`it has ${shots.length} shots; ${n} were asked for`);
  const out = shots.slice(0, 12).map((s, i) => {
    const pic = cleanSubject(String(s?.picture || '').trim()), mot = cleanSubject(String(s?.motion || '').trim());
    for (const r of [...(pic.replaced || []), ...(mot.replaced || [])]) replaced.add(r);
    if (words(pic.subject) < 8) problems.push(`shot ${i + 1}'s picture is too short to paint (${words(pic.subject)} words; write who, where, light and framing)`);
    if (words(pic.subject) > 80) problems.push(`shot ${i + 1}'s picture is too long (${words(pic.subject)} words)`);
    if (words(mot.subject) < 3) problems.push(`shot ${i + 1} does not say what moves`);
    if (/\b(text|caption|title card|logo|subtitle)s?\b/i.test(pic.subject)) problems.push(`shot ${i + 1} asks for text in the picture`);
    const secs = Math.max(SHOT_MIN, Math.min(SHOT_MAX, Math.round(Number(s?.seconds) || 4)));
    return { picture: pic.subject.replace(/\s+/g, ' '), motion: mot.subject.replace(/\s+/g, ' '), seconds: secs, ...(i > 0 && s?.continues === true ? { continues: true } : {}) };
  });
  const total = out.reduce((a, s) => a + s.seconds, 0);
  if (out.length && (total < seconds * 0.7 || total > seconds * 1.3)) problems.push(`the shots add up to ${total} s; about ${seconds} s were asked for`);
  return { plan: { title: String(o?.title || '').trim().slice(0, 80) || 'Untitled', shots: out, seconds: total, replaced: [...replaced] }, problems };
}

/**
 * How one shot's take is filmed (2026-12-07, multi-take films): a shot that continues the previous one is a Wan 2.2 Fun InP
 * bridge from the previous take's last frame (only when that frame passed its face check) to this shot's checked still;
 * otherwise an image-to-video take from this shot's own still. `index` is 0-based. → {kind: 'bridge'|'i2v', why}
 */
export function takeKind(shot, index, prev, { bridge = false } = {}) {
  if (!shot?.continues || index < 1 || !prev?.lastFrame) return { kind: 'i2v', why: 'starts from its own still' };
  if (!bridge) return { kind: 'i2v', why: 'no worker can bridge two stills (Wan 2.2 Fun InP)' };
  if (!prev.lastFrameOk) return { kind: 'i2v', why: `shot ${index}'s last frame failed its check (${prev.lastFrameWhy || 'not checked'}); starting from this shot's own still` };
  return { kind: 'bridge', why: `continues shot ${index} from its last frame` };
}

/** Framing words a shot's picture should carry; a picture without one gets "medium shot" so the painter frames it. */
export function withFraming(picture) {
  return /\b(wide|establishing|medium|close[- ]?up|closeup|extreme close|over[- ]the[- ]shoulder|aerial|full[- ]body)\b/i.test(picture) ? picture : `medium shot, ${picture}`;
}
