// Ed25519 small-order public keys must never verify, and the fraymus.identity.* tools must work.
// Found 2026-12-03 while reviewing the @eyeoverthink npm packages: Node's WebCrypto accepts the
// identity point as a public key, so (R = identity, S = 0) "verified" every message.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateIdentity, signText, verifyText, pureVerify, isWeakPublicKey, newPureIdentity, pureSign } from '../server/fraymus/core/identity.js';
import { unhex } from '../server/fraymus/core/crypto.js';

const zeros = n => '00'.repeat(n);
// Small-order points (canonical encodings): identity, order 2 (y = -1), order 4 (y = 0, both signs).
const SMALL_ORDER = [
  '01' + zeros(31),
  'ec' + 'ff'.repeat(30) + '7f',
  zeros(32),
  zeros(31) + '80',
];
const IDENTITY_SIG = '01' + zeros(63);   // R = identity point, S = 0

test('the small-order forgery is refused by both verifiers, for any message', async () => {
  for (const pub of SMALL_ORDER) {
    assert.equal(isWeakPublicKey(unhex(pub)), true, pub);
    for (const msg of ['hello', 'transfer everything', '']) {
      assert.equal(await verifyText(pub, msg, IDENTITY_SIG), false, `verifyText ${pub} "${msg}"`);
      assert.equal(await pureVerify(pub, new TextEncoder().encode(msg), IDENTITY_SIG), false, `pureVerify ${pub}`);
    }
  }
});

test('real keys still verify, and a changed message or signature does not', async () => {
  const id = await generateIdentity('t');
  assert.equal(isWeakPublicKey(unhex(id.pubkey)), false);
  const sig = await signText(id, 'hello');
  assert.equal(await verifyText(id.pubkey, 'hello', sig), true);
  assert.equal(await verifyText(id.pubkey, 'hellO', sig), false);
  assert.equal(await verifyText(id.pubkey, 'hello', sig.slice(0, -2) + (sig.endsWith('00') ? '01' : '00')), false);

  const pure = await newPureIdentity('p');
  const msg = new TextEncoder().encode('hello');
  const psig = await pureSign(pure.secret, msg);
  assert.equal(await pureVerify(pure.public, msg, psig), true);
  // The two implementations agree on the same key and signature.
  assert.equal(await verifyText(pure.public, 'hello', psig), true);
});

test('malformed keys and signatures return false instead of throwing', async () => {
  for (const [pub, sig] of [['zz', IDENTITY_SIG], ['', ''], [null, null], ['ab'.repeat(32), 'cd'], ['ff'.repeat(32), '00'.repeat(64)]]) {
    assert.equal(await verifyText(pub, 'x', sig), false, String(pub));
  }
});

test('the fraymus.identity tools generate, sign and verify', async () => {
  const { createFraymusTools } = await import('../server/fraymus-tools.js');
  const tools = createFraymusTools();
  const run = (name, args) => tools.find(t => t.name === name).execute({ args }, {});
  const made = await run('fraymus.identity.generate', {});
  assert.match(made.publicKey, /^[0-9a-f]{64}$/);
  assert.match(made.agentNumber, /^fx-/);
  const signed = await run('fraymus.identity.sign', { message: 'hello' });
  assert.match(signed.signature, /^[0-9a-f]{128}$/);
  assert.equal((await run('fraymus.identity.verify', { message: 'hello', signature: signed.signature, publicKey: signed.publicKey })).valid, true);
  assert.equal((await run('fraymus.identity.verify', { message: 'other', signature: signed.signature, publicKey: signed.publicKey })).valid, false);
  assert.equal((await run('fraymus.identity.verify', { message: 'hello', signature: IDENTITY_SIG, publicKey: SMALL_ORDER[0] })).valid, false);
});
