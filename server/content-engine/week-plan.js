/**
 * The week a voice note becomes (2026-12-10): 5 weekdays × 8 slots = 40 drafts, ready at 09:00 each day.
 *
 * Per day: one short video's caption on TikTok, Instagram Reels and YouTube Shorts (the same clip, three captions),
 * one LinkedIn post, two X posts, one Instagram still/carousel caption and one Threads post. Day d is built on hook d;
 * the second X post uses hook 5+d when there is one, so a 10-hook week gives each day two angles.
 *
 * Pure: dates in, plan out.
 */

export const DAY_SLOTS = Object.freeze([
  { kind: 'short', platform: 'tiktok', what: 'caption for a vertical short video of this idea (the video is the speaker saying it)' },
  { kind: 'short', platform: 'instagram', what: 'Reels caption for the same short video' },
  { kind: 'short', platform: 'youtube', what: 'YouTube Shorts title and description for the same short video' },
  { kind: 'post', platform: 'linkedin', what: 'LinkedIn post: a first-person lesson, short paragraphs' },
  { kind: 'post', platform: 'x', what: 'X post: one idea, punchy' },
  { kind: 'post', platform: 'x', what: 'X post: a different angle', second: true },
  { kind: 'still', platform: 'instagram', what: 'Instagram caption for a still or carousel built on the hook' },
  { kind: 'post', platform: 'threads', what: 'Threads post, conversational' },
]);

export const DAYS = 5;
export const READY_HOUR = 9;

const pad = n => String(n).padStart(2, '0');
/** Local calendar date "YYYY-MM-DD". Pure. */
export const isoDay = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/**
 * The 5 weekdays the batch covers: from `start` (a "YYYY-MM-DD" or Date; default tomorrow), skipping Saturday and
 * Sunday. Each day carries its 09:00 local timestamp. Pure given `now`.
 */
export function weekDays(start = null, { now = Date.now(), days = DAYS } = {}) {
  let d;
  if (start) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(start));
    if (!m) throw Object.assign(new Error('startDate must be YYYY-MM-DD'), { status: 400 });
    d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    if (isoDay(d) !== String(start)) throw Object.assign(new Error(`startDate ${start} is not a real date`), { status: 400 });
  } else { d = new Date(now); d.setDate(d.getDate() + 1); }
  d.setHours(READY_HOUR, 0, 0, 0);
  const out = [];
  while (out.length < days) {
    const wd = d.getDay();
    if (wd !== 0 && wd !== 6) out.push({ day: isoDay(d), readyAt: d.getTime(), weekday: d.toLocaleDateString('en-US', { weekday: 'short' }) });
    d.setDate(d.getDate() + 1);
  }
  return out;
}

/** Every slot of the week with the hook it is built on. Needs at least one hook per day. Pure. */
export function planSlots(hooks, days) {
  if (!Array.isArray(hooks) || hooks.length < days.length) throw new Error(`need ${days.length} grounded hooks, have ${hooks?.length || 0}`);
  const slots = [];
  days.forEach((day, d) => {
    DAY_SLOTS.forEach((s, i) => {
      const hook = s.second && hooks[days.length + d] ? hooks[days.length + d] : hooks[d];
      slots.push({ ...s, dayIndex: d, slot: i + 1, day: day.day, readyAt: day.readyAt, weekday: day.weekday, hook });
    });
  });
  return slots;
}
