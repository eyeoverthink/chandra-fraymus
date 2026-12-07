/**
 * Voice circuit breaker — one shared memory of whether the cloned voice (VoiceStudio) is down.
 *
 * Between 2026-11-19 and 11-25 VoiceStudio answered every line with HTTP 500 and the dream reel kept starting a film
 * into it, 24 a day: 210 failed jobs. Every caller now reports each failed and each good line here. After `threshold`
 * failures within `windowMs` (with no success between) the breaker opens: the voice is treated as down for
 * `cooldownMs`, callers fail fast instead of calling it, and loops that would start a film into it (dream reel) wait.
 * When the cooldown ends one more try is allowed; a success closes the breaker, a failure opens it again.
 *
 * No other voice is substituted here: a cloud TTS fallback would send the owner's text off this network.
 */

export function createBreaker({ threshold = 3, windowMs = 10 * 60_000, cooldownMs = 20 * 60_000, now = () => Date.now(), name = 'voice' } = {}) {
  let failures = [], openedAt = null, lastReason = null, opens = 0;
  const prune = () => { const t = now(); failures = failures.filter(f => t - f <= windowMs); };
  const isOpen = () => {
    if (openedAt == null) return false;
    if (now() - openedAt >= cooldownMs) { openedAt = null; failures = []; return false; }   // half-open: the next call is a try
    return true;
  };
  return {
    name,
    recordFailure(reason = '') {
      lastReason = String(reason || 'failed').slice(0, 160);
      failures.push(now()); prune();
      if (openedAt == null && failures.length >= threshold) {
        openedAt = now(); opens++;
        console.warn(`[${name}-breaker] open: ${failures.length} failures within ${Math.round(windowMs / 60000)} min (${lastReason}); paused for ${Math.round(cooldownMs / 60000)} min`);
      }
      return isOpen();
    },
    recordSuccess() {
      if (openedAt != null || failures.length) console.log(`[${name}-breaker] closed: the voice answered again`);
      failures = []; openedAt = null; lastReason = null;
    },
    isOpen,
    status() {
      const open = isOpen(); prune();
      return { open, failures: failures.length, threshold, openedAt, until: open ? openedAt + cooldownMs : null, reason: lastReason, opens };
    },
    reset() { failures = []; openedAt = null; lastReason = null; },
  };
}

const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
/** The one breaker every VoiceStudio caller in this process shares. */
export const voiceBreaker = createBreaker({
  threshold: num(process.env.CREATION_VS_BREAKER_FAILURES, 3),
  windowMs: num(process.env.CREATION_VS_BREAKER_WINDOW_MS, 15 * 60_000),
  cooldownMs: num(process.env.CREATION_VS_COOLDOWN_MS, 20 * 60_000),
  name: 'voicestudio',
});

/** Backoff between tries of one line: 2 s, 6 s, 18 s. */
export const VOICE_RETRY_DELAYS_MS = Object.freeze([2000, 6000, 18000]);

/**
 * Call `fn` until it succeeds, waiting `delays` between tries; every failure is reported to `breaker`, and once the
 * breaker opens no further try is made. Throws the last error.
 */
export async function withVoiceRetry(fn, { breaker = voiceBreaker, delays = VOICE_RETRY_DELAYS_MS, sleep = ms => new Promise(r => setTimeout(r, ms)), probeWhenOpen = false } = {}) {
  if (breaker.isOpen()) {
    // a caller already committed to this voice (a film half-voiced in it) may make one probe, no retries: a success closes the breaker
    if (probeWhenOpen) { try { const r = await fn(1); breaker.recordSuccess(); return r; } catch (e) { breaker.recordFailure(e?.message); throw Object.assign(e, { breakerOpen: true }); } }
    const s = breaker.status(); throw Object.assign(new Error(`the voice is marked down until ${new Date(s.until).toISOString()} (${s.reason})`), { status: 503, breakerOpen: true });
  }
  let last = null;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    try { const r = await fn(attempt + 1); breaker.recordSuccess(); return r; }
    catch (e) {
      last = e;
      if (breaker.recordFailure(e?.message) || attempt === delays.length) break;
      await sleep(delays[attempt]);
    }
  }
  throw last;
}

/** Whether a loop that only exists to make films (the dream reel) may start one now. False while the voice is down. */
export function shouldStartDreamReel(breaker = voiceBreaker) {
  return !breaker.isOpen();
}
