// REA target reading: on 2026-12-04 agents passed "server/mcp/server.js" nineteen times and each run analysed
// 20 characters of "pasted text" (the name) instead of the file. Relative paths are paths; a few words are refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { PROJECT_ROOT } from '../server/config.js';
import { detectTargetType, reaTargetProblem, resolveTargetPath, REA_MIN_TEXT } from '../server/intelligence/rea-protocol.js';

test('a repo-relative path is a path, resolved from the project folder', () => {
  assert.equal(detectTargetType('server/mcp/server.js'), 'path');
  assert.equal(detectTargetType('server\\mcp\\server.js'), 'path');
  assert.equal(detectTargetType('package.json'), 'path');
  assert.equal(resolveTargetPath('server/mcp/server.js'), join(PROJECT_ROOT, 'server', 'mcp', 'server.js'));
  assert.equal(reaTargetProblem('server/mcp/server.js'), null);
});

test('a relative path that does not exist is refused before a run starts, with where it looked', () => {
  const p = reaTargetProblem('server/logs/voice_requests.log');
  assert.match(p, /no such file or folder: server\/logs\/voice_requests\.log/);
  assert.match(p, /relative paths are read from/);
});

test('prose, URLs and short words keep their old meaning', () => {
  assert.equal(detectTargetType("server logs for 'vaughn-one' voice requests"), 'text');
  assert.equal(detectTargetType('VoiceStudio HTTP 500 error'), 'text');
  assert.equal(detectTargetType('https://example.com/a.js'), 'url');
  assert.equal(detectTargetType('vaughn-one'), 'text');
  assert.match(reaTargetProblem('vaughn-one'), /only 10 characters of text/);
  assert.equal(reaTargetProblem('x'.repeat(REA_MIN_TEXT)), null);
});

test('a path outside the readable folders is refused', () => {
  assert.match(reaTargetProblem('C:/Windows/System32/drivers/etc/hosts'), /outside the folders REA may read/);
});
