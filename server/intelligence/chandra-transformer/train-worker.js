// Worker thread: trains and evaluates the Chandra Transformer off the main thread.
import { parentPort, workerData } from 'node:worker_threads';
import { evaluateHeldOut, evaluateTransfer } from './train.js';
import { serialize, paramCount } from './model.js';

try {
  const { rows, options, transfer } = workerData;
  const started = Date.now();
  const { result, model, options: used } = evaluateHeldOut(rows, options, (e) => parentPort.postMessage({ type: 'epoch', ...e }));
  const g1 = transfer ? evaluateTransfer(rows, used, (f) => parentPort.postMessage({ type: 'fold', family: f.family, pass: f.pass })) : null;
  parentPort.postMessage({ type: 'done', g2: result, g1, params: paramCount(model), options: used, seconds: Math.round((Date.now() - started) / 1000), model: serialize(model, { trainedOn: result.n.train }) });
} catch (e) {
  parentPort.postMessage({ type: 'error', error: String(e?.message || e) });
}
