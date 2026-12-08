// The local Ollama watchdog's decision (2026-12-07: Ollama stopped at 08:30 and nothing started it again for 12 hours).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watchdogDecision, OLLAMA_DOWN_MS, OLLAMA_RETRY_MS } from '../server/intelligence/ollama-watchdog.js';

const base = { url: 'http://127.0.0.1:11434', platform: 'win32', appExists: true, enabled: true, lastStartAt: 0 };
const t0 = 1_000_000_000;

test('it waits until Ollama has been down for the whole grace period', () => {
  assert.equal(watchdogDecision({ ...base, downSince: t0, now: t0 + OLLAMA_DOWN_MS - 1 }).start, false);
  assert.equal(watchdogDecision({ ...base, downSince: t0, now: t0 + OLLAMA_DOWN_MS }).start, true);
});

test('an Ollama that answers is left alone', () => {
  const d = watchdogDecision({ ...base, downSince: null, now: t0 });
  assert.equal(d.start, false); assert.equal(d.why, 'answering');
});

test('it tries again only after the retry gap', () => {
  const now = t0 + 10 * OLLAMA_DOWN_MS;
  assert.equal(watchdogDecision({ ...base, downSince: t0, now, lastStartAt: now - OLLAMA_RETRY_MS + 1 }).start, false);
  assert.equal(watchdogDecision({ ...base, downSince: t0, now, lastStartAt: now - OLLAMA_RETRY_MS }).start, true);
});

test('it never starts an Ollama on another machine, another OS, a missing install, or when turned off', () => {
  const down = { downSince: t0, now: t0 + 2 * OLLAMA_DOWN_MS };
  for (const [over, why] of [
    [{ url: 'http://100.99.98.101:11434' }, /not on this PC/],
    [{ platform: 'linux' }, /Windows/],
    [{ appExists: false }, /not installed/],
    [{ enabled: false }, /turned off/],
  ]) {
    const d = watchdogDecision({ ...base, ...down, ...over });
    assert.equal(d.start, false, JSON.stringify(over)); assert.match(d.why, why);
  }
  assert.equal(watchdogDecision({ ...base, ...down, url: 'http://localhost:11434' }).start, true);
});
