// Worker thread for the findings dashboard: runs the read-only scanRepo off the server's event loop.
// Round 20 (r20-sec finding 1): the worker used to post a hand-picked subset and dropped `coverage` and `sinkSites`, so
// every dashboard scan stored coverage = NULL and the sink-twin guard ran against an empty set. It now passes the whole
// result through; only the SARIF document is cut to the part the store reads (its driver version). A test compares the
// worker's keys with scanRepo's, so the two cannot drift again.
import { parentPort, workerData } from 'node:worker_threads';
import { scanRepo } from './scan.js';

try {
  const r = scanRepo(workerData.root, workerData.opts || {});
  const driver = r.sarif?.runs?.[0]?.tool?.driver;
  parentPort.postMessage({ result: { ...r, sarif: { runs: [{ tool: driver ? { driver: { name: driver.name, version: driver.version } } : null }] } } });
} catch (e) {
  parentPort.postMessage({ error: e.message });
}
