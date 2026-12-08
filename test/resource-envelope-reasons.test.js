// Why Chandra counts itself "under resource pressure", in words (2026-12-07: the local Ollama was down for 12 hours and
// every cast build failed only with "resource pressure").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pressureReasons } from '../server/intelligence/resource-envelope.js';

const calm = { heapMB: 120, dbSizeMB: 1900, concurrentRuns: 0, ollamaLatencyMs: 90, ollamaAvailable: true, busMessagesPerMin: 5, ollamaQueueRatio: 0 };

test('a calm reading has no reasons', () => {
  assert.deepEqual(pressureReasons(0.2, calm), []);
});

test('an Ollama that does not answer is named as such, not as slowness', () => {
  assert.deepEqual(pressureReasons(0.35, { ...calm, ollamaAvailable: false, ollamaLatencyMs: 30_000 }), ['the local Ollama is not answering']);
});

test('a slow Ollama, memory, runs, bus and queue each give their own reason with the number', () => {
  const r = pressureReasons(0.3, { ...calm, ollamaLatencyMs: 25_000, heapMB: 500, concurrentRuns: 7, busMessagesPerMin: 90, ollamaQueueRatio: 0.9 });
  assert.deepEqual(r, [
    "Chandra's memory is at 500 MB",
    '7 runs at once',
    'the local Ollama answers in 25000 ms',
    '90 bus messages a minute',
    'the model queue is 90% full',
  ]);
});

test('overall pressure on its own is reported with its value', () => {
  assert.deepEqual(pressureReasons(0.65, calm), ['overall pressure 0.65']);
});

test('no reading yet gives no reasons', () => {
  assert.deepEqual(pressureReasons(0, null), []);
});
