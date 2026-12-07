// Worker thread: learns owned routes (exact wordings and frames) off the main thread.
import { parentPort, workerData } from 'node:worker_threads';
import { learnExact, learnFrames } from './owned-routes.js';

try {
  const t0 = Date.now();
  const { examples } = workerData;
  parentPort.postMessage({ exact: learnExact(examples), frames: learnFrames(examples), ms: Date.now() - t0 });
} catch (e) {
  parentPort.postMessage({ error: String(e?.message || e) });
}
