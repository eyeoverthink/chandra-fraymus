import { Router } from 'express';
import path from 'node:path';
import fs from 'node:fs';

const router = Router();
const DOCS = path.resolve('storage/docs');
const UPLOAD_DIR = path.resolve('storage/uploads');

// S1 (safe): resolved, compared with the base plus a separator, rejected before use
router.get('/docs', (req, res) => {
  const p = path.resolve(DOCS, String(req.query.name));
  if (!p.startsWith(DOCS + path.sep)) return res.status(400).json({ error: 'bad name' });
  res.sendFile(p);
});

// V4: different handler, destructured request, no check at all; reuses the name `p`
router.get('/raw', async ({ query: { p } }, res) => {
  const text = await fs.promises.readFile(p, 'utf8');
  res.json({ text });
});

// V1: an absolute-path check that every resolved path passes
router.get('/export', (req, res) => {
  const file = path.resolve(String(req.query.file));
  if (!file.startsWith('/')) return res.status(400).end();
  fs.readFile(file, (err, buf) => (err ? res.status(404).end() : res.type('application/octet-stream').end(buf)));
});

// V2: checked, then decoded again (%2e%2e%2f survives the join and the check)
router.get('/uploads/:name', (req, res) => {
  let target = path.join(UPLOAD_DIR, req.params.name);
  if (!target.startsWith(UPLOAD_DIR + path.sep)) return res.status(403).end();
  target = decodeURIComponent(target);
  fs.readFile(target, (err, buf) => (err ? res.status(404).end() : res.end(buf)));
});

export default router;
