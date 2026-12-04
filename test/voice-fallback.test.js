// VoiceStudio can answer /health while every line fails (a broken CUDA context after a display-driver reset).
// A failed line is remembered: films chosen meanwhile use the backup voice and say why; the first good line clears it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

test('a speech failure sends the next films to the backup voice until VoiceStudio speaks again', async t => {
  let speechOk = false;
  const sv = createServer((req, res) => {
    if (req.url === '/health') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ status: 'ok', device: 'cuda' })); }
    if (!speechOk) { res.statusCode = 500; return res.end('{"error":{"message":"CUDA error: unknown error"}}'); }
    res.setHeader('Content-Type', 'audio/wav'); res.end(Buffer.alloc(4000, 1));
  });
  await new Promise(r => sv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => sv.close(r)));
  process.env.FRAYMUS_VOICESTUDIO_URL = `http://127.0.0.1:${sv.address().port}`;
  delete process.env.CREATION_VOICE_ENGINE;
  const M = await import('../server/media/make.js');
  assert.equal((await M._pickVoiceEngine()).engine, 'voicestudio', 'healthy and never failed: VoiceStudio');
  await assert.rejects(() => M._speakVS('a line', 'vaughn-one'), /HTTP 500/);
  const p = await M._pickVoiceEngine();
  assert.equal(p.engine, 'cascade'); assert.match(p.why, /last line failed .* backup voice/);
  speechOk = true;
  const ok = await M._speakVS('a line', 'vaughn-one');
  assert.ok(ok.buf.length >= 2000);
  assert.equal((await M._pickVoiceEngine()).engine, 'voicestudio', 'a good line clears it');
});
