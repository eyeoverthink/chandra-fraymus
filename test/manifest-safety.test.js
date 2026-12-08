// Override safety lines (server/fleet/manifest.js, server/daemon/engine.js evolvedOverride), live bug 2026-12-08: the
// daemon's prompt evolution re-wrote data/agents/concierge.md with `privacy: pii` - a value only worked out at parse
// time from the words "customer-facing" - and that stale line outlived the shipped default's `privacy: none`, so every
// concierge call went through the privacy seal.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'chandra-test-data-manifest-safety-'));
mkdirSync(join(root, 'agents')); mkdirSync(join(root, 'data', 'agents'), { recursive: true });
copyFileSync(new URL('../agents/concierge.md', import.meta.url), join(root, 'agents', 'concierge.md'));
// a shipped customer-facing agent with no privacy line (pii by default) and one that declares pii
writeFileSync(join(root, 'agents', 'helpdesk.md'), `---\nid: helpdesk\nname: Helpdesk\nrole: Support tickets\ntools: *\n---\nYou answer customer tickets.\n`);
process.env.CHANDRA_DATA_DIR = join(root, 'data');
process.env.CHANDRA_NO_LOOPS = '1';

const { loadManifests, loadDefaultManifests, writeOverride, parseManifest, safetyFrontLines } = await import('../server/fleet/manifest.js');
const { privacyMode } = await import('../server/privacy/phi-seal.js');
const { evolvedOverride } = await import('../server/daemon/engine.js');
const overridePath = id => join(root, 'data', 'agents', `${id}.md`);
const PATTERNS = '\n\n[Proven Patterns — injected by daemon at 2026-12-08T07:49:34.075Z]\n- Verified: "x" (javascript, 1 iteration)';
const evolve = id => {
  const m = loadManifests().get(id);
  const prompt = m.systemPrompt.replace(/\n\n\[Proven Patterns[\s\S]*$/, '') + PATTERNS.replace('07:49', '08:' + String(Math.random()).slice(2, 4));
  writeOverride(...evolvedOverride(m, prompt, loadDefaultManifests().get(id)));
  return loadManifests().get(id);
};

test('a defaulted pii is not written out; a declared one is', () => {
  const defaulted = parseManifest(readFileSync(join(root, 'agents', 'helpdesk.md'), 'utf8'));
  assert.equal(defaulted.privacy, 'pii');
  assert.equal(defaulted.privacyDefaulted, true);
  assert.ok(!safetyFrontLines(defaulted).some(l => l.startsWith('privacy:')));
  const declared = parseManifest(`---\nid: x\nname: X\nprivacy: pii\n---\nHi\n`);
  assert.ok(safetyFrontLines(declared).includes('privacy: pii'));
  assert.ok(safetyFrontLines(parseManifest(readFileSync(join(root, 'agents', 'concierge.md'), 'utf8'))).includes('privacy: none'));
});

test('an evolved concierge keeps privacy: none, evolution after evolution', () => {
  for (let i = 0; i < 3; i++) {
    const c = evolve('concierge');
    assert.equal(privacyMode(c, {}), null);
    assert.equal(c.privacyOptOut, true);
  }
  const text = readFileSync(overridePath('concierge'), 'utf8');
  assert.match(text, /^privacy: none$/m);
  assert.match(text, /^written_by: daemon$/m);
  // a defaulted pii on a shipped agent is still pii after evolution, and still not written as a setting
  const h = evolve('helpdesk');
  assert.equal(privacyMode(h, {}), 'pii');
  assert.doesNotMatch(readFileSync(overridePath('helpdesk'), 'utf8'), /^privacy:/m);
});

test('a stale daemon-written privacy: pii (live concierge.md, no written_by line) heals at load', () => {
  const live = readFileSync(new URL('../agents/concierge.md', import.meta.url), 'utf8')
    .replace(/^# .*\r?\n/m, '').replace(/^privacy: none$/m, 'privacy: pii').replace(/^model:\s*\r?\n/m, '');
  writeFileSync(overridePath('concierge'), live.trimEnd() + PATTERNS + '\n');
  const c = loadManifests().get('concierge');
  assert.equal(privacyMode(c, {}), null);
  assert.equal(c.memoryGeneral, true);
  // the daemon's next evolution writes the healed value down
  evolve('concierge');
  assert.match(readFileSync(overridePath('concierge'), 'utf8'), /^privacy: none$/m);
  assert.equal(privacyMode(loadManifests().get('concierge'), {}), null);
});

test('a deliberate owner privacy: pii override still wins, through daemon evolution too', () => {
  const c = loadManifests().get('concierge');
  writeOverride({ ...c, privacy: 'pii', privacyOptOut: false, privacyDefaulted: false });   // the agent editor
  assert.match(readFileSync(overridePath('concierge'), 'utf8'), /^written_by: owner$/m);
  assert.equal(privacyMode(loadManifests().get('concierge'), {}), 'pii');
  const evolved = evolve('concierge');
  assert.equal(privacyMode(evolved, {}), 'pii');
  assert.match(readFileSync(overridePath('concierge'), 'utf8'), /^written_by: owner$/m);
  // an unmarked override that is not the old bug's shape (no daemon block) is used as written
  writeFileSync(overridePath('concierge'), `---\nid: concierge\nname: Concierge\ntools: *\nprivacy: pii\n---\nYou are the customer-facing front door.\n`);
  assert.equal(privacyMode(loadManifests().get('concierge'), {}), 'pii');
});
