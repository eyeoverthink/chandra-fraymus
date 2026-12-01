import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SENSORY_REGIONS, EXTERNAL_KEYS } from '../server/intelligence/sensory-channels.js';
import { nomadAdminUrl } from '../server/intelligence/external-senses.js';

test('the nomad sense: an outward channel, the admin found beside the library, mapped where a channel must be', () => {
  assert.ok(EXTERNAL_KEYS.includes('nomad'));
  const r = SENSORY_REGIONS.nomad;
  // its own spot on the grid: no other channel sits on the same neuron
  assert.ok(!Object.entries(SENSORY_REGIONS).some(([k, o]) => k !== 'nomad' && o.tx === r.tx && o.ty === r.ty));
  assert.equal(nomadAdminUrl({ NOMAD_KIWIX_URL: 'http://fraymus-home:8090' }), 'http://fraymus-home:8085');
  assert.equal(nomadAdminUrl({ NOMAD_KIWIX_URL: 'http://fraymus-home:8090', NOMAD_ADMIN_URL: 'http://nomad.local:9000/' }), 'http://nomad.local:9000');
  assert.equal(nomadAdminUrl({}), null, 'no library configured: no admin to ask');
  // CLAUDE.md: a new channel is mapped in the attention gate and in active inference, or it is a sense nothing acts on
  for (const f of ['attention-gate.js', 'active-inference.js']) assert.match(readFileSync(new URL(`../server/intelligence/${f}`, import.meta.url), 'utf8'), /'nomad'|\bnomad:/, f);
});
