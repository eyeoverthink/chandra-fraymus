// Worker thread for the consciousness audit. The four proofs over the CTRNN are pure, synchronous maths that took
// ~27 s on the server's main thread and froze every request while they ran (found 2026-12-04: /api/health waited 29 s;
// the daemon runs an audit every cycle and at start). The audit only ever reads ctrnn.snapshot(), so it runs here on
// the snapshot the main thread hands over — the live network is never touched from this thread.
import { parentPort, workerData } from 'node:worker_threads';
import { auditCTRNNConsciousness } from './ctrnn-substrate.js';

try {
  const { snap, opts } = workerData;
  const result = auditCTRNNConsciousness({ snapshot: () => snap }, opts);
  parentPort.postMessage({ ok: true, result });
} catch (e) {
  parentPort.postMessage({ ok: false, error: String(e?.stack || e) });
}
