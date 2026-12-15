// Pure helpers for the Timeline tab (unit-tested in test/media-timeline-client.test.js).

export const DEFAULT_CLIP_SECONDS = 4;

/** A copy of `list` with the item at `from` moved to `to`. */
export function moveItem(list, from, to) {
  const out = [...list];
  if (from === to) return out;
  const [x] = out.splice(from, 1);
  out.splice(to, 0, x);
  return out;
}

/** A clip's length as the render will use it (estimated when the source length is not known yet). */
export function clipLength(c) {
  if (c.duration != null) return Number(c.duration);
  const start = Number(c.trimIn || 0);
  if (c.trimOut != null) return Math.max(0.1, Number(c.trimOut) - start);
  const src = c.sourceSeconds ?? c.spec?.seconds ?? DEFAULT_CLIP_SECONDS;
  return Math.max(0.1, Number(src) - start);
}

export function totalLength(clips) {
  return +clips.reduce((s, c) => s + clipLength(c), 0).toFixed(3);
}

export function formatTime(s) {
  const t = Math.floor(Math.max(0, Number(s) || 0));
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
}

/** Card width in px: proportional to the clip's share of the timeline, never under minPx. */
export function cardWidth(len, total, minPx, trackPx) {
  if (!(total > 0)) return minPx;
  return Math.max(minPx, Math.round((len / total) * trackPx));
}

/** Job ids still queued or running (poll these). */
export function activeJobIds(clips) {
  return clips.filter(c => c.jobId && ['queued', 'running'].includes(c.status?.state)).map(c => c.jobId);
}
