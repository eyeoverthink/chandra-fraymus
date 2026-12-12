// Worker thread for the findings dashboard: runs the read-only scanRepo off the server's event loop.
import { parentPort, workerData } from 'node:worker_threads';
import { scanRepo } from './scan.js';

try {
  const r = scanRepo(workerData.root, workerData.opts || {});
  // the SARIF document is large and the store does not need it; keep what recordScan reads
  parentPort.postMessage({ result: { findings: r.findings, skipped: r.skipped, scannedFiles: r.scannedFiles, suppressed: r.suppressed, counts: r.counts, notes: r.notes, stats: r.stats, sarif: { runs: [{ tool: r.sarif.runs[0].tool && { driver: { version: r.sarif.runs[0].tool.driver.version } } }] } } });
} catch (e) {
  parentPort.postMessage({ error: e.message });
}
