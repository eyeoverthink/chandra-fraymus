// A fetch over node:http with no response-header deadline.
//
// Node's fetch stops waiting for response headers after 300 s (undici headersTimeout), whatever the AbortSignal says.
// A non-streamed Ollama reply sends its headers only when the whole reply is done, and a first call to a model that is not
// loaded yet spends minutes just reading 20 GB of weights from disk (gauntlet r5 app bench: qwen3:32b never answered).
// Through node:http the caller's AbortSignal is the only limit. Returns a standard Response.
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

export function httpFetch(url, { method = 'GET', headers = {}, body, signal, redirect } = {}) {
  void redirect;   // node:http never follows redirects, which is what callers passing redirect:'error' want
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.from(body);
    const plain = headers instanceof Headers ? Object.fromEntries(headers.entries()) : { ...headers };
    const lib = String(url).startsWith('https:') ? https : http;
    const req = lib.request(url, { method, headers: { ...plain, ...(payload ? { 'Content-Length': payload.length } : {}) } }, res => {
      const out = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v != null) out.set(k, Array.isArray(v) ? v.join(', ') : String(v));
      const status = res.statusCode || 0;
      resolve(new Response(status === 204 || status === 304 ? null : Readable.toWeb(res), { status, headers: out }));
    });
    const onAbort = () => req.destroy(signal.reason instanceof Error ? signal.reason : Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
    if (signal) { if (signal.aborted) return onAbort(); signal.addEventListener('abort', onAbort, { once: true }); req.on('close', () => signal.removeEventListener('abort', onAbort)); }
    req.on('error', reject);
    req.end(payload);
  });
}
