// Red-team R4 (2026-12-07, F:\Claude-Work\chandra-gauntlet\r2-client-7-redteam\poc-3-ssrf-ipv6-mapped.mjs): the URL
// parser rewrites [::ffff:127.0.0.1] to [::ffff:7f00:1] and the old classifyHost called that 'public', so the agent
// browser and Hermes fetches reached loopback, LAN and cloud-metadata addresses. Every form below must be non-public.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyHost } from '../server/fraymus-os/registry.js';
import { assertPublicPageUrl } from '../server/browser/service.js';

const NON_PUBLIC = {
  // IPv4-mapped / SIIT / IPv4-compatible / NAT64 / 6to4 forms of loopback, metadata and LAN
  '[::ffff:7f00:1]': 'local', '::ffff:127.0.0.1': 'local', '[0:0:0:0:0:ffff:7f00:1]': 'local', '::ffff:0:7f00:1': 'local',
  '[::127.0.0.1]': 'local', '::7f00:1': 'local', '64:ff9b::7f00:1': 'local', '[64:ff9b::a9fe:a9fe]': 'private',
  '2002:7f00:1::1': 'local', '::ffff:a9fe:a9fe': 'private', '::ffff:c0a8:1': 'private', '64:ff9b:1::1': 'private',
  // numeric IPv4 shorthands the URL parser (and Chromium) accept
  '2130706433': 'local', '0x7f.1': 'local', '127.1': 'local', '0177.0.0.1': 'local', '0x7f000001': 'local', '0': 'local',
  '169.254.169.254': 'private', '2852039166': 'private',
  // ranges the old matcher missed
  'fec0::1': 'private', 'fe80::1%eth0': 'private', 'fd00::1': 'private', '100.100.1.1': 'private',
  '198.18.0.1': 'reserved', '224.0.0.1': 'reserved', '255.255.255.255': 'reserved', 'ff02::1': 'reserved', '2001::1': 'reserved',
  '[::]': 'local', '::1': 'local', '0.0.0.0': 'local',
  // names
  'localhost.': 'local', 'LOCALHOST': 'local', 'a.localhost': 'local', 'nas.local': 'private', 'x.internal': 'private', 'router': 'private',
};

test('R4: every loopback / private / reserved form is classified non-public', () => {
  for (const [host, want] of Object.entries(NON_PUBLIC)) assert.equal(classifyHost(host), want, host);
});

test('R4: public addresses stay public', () => {
  for (const host of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '[2a00:1450:4009:81f::200e]', 'example.com', '2002:0808:0808::1'])
    assert.equal(classifyHost(host), 'public', host);
  for (const host of ['', 'http://evil', 'a b', 'x@y']) assert.equal(classifyHost(host), 'invalid', JSON.stringify(host));
});

test('R4: the agent browser guard refuses the PoC URLs before any lookup', async () => {
  for (const url of ['http://[::ffff:127.0.0.1]:8787/', 'http://[0:0:0:0:0:ffff:7f00:1]/', 'http://[::ffff:a9fe:a9fe]/', 'http://[::ffff:c0a8:1]/',
    'http://[fec0::1]/', 'http://[64:ff9b::7f00:1]/', 'http://198.18.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://127.1/'])
    await assert.rejects(assertPublicPageUrl(url), /not a public address/, url);
});
