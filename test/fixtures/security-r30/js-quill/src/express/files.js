import { Router } from 'express';
import multer from 'multer';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
const ALLOWED = new Set(['application/pdf', 'image/png', 'image/jpeg']);
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 }, fileFilter: (_req, f, cb) => cb(null, ALLOWED.has(f.mimetype)) });
const router = Router();
router.post('/files', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(415).end();
  const key = `${req.user.sub}/${randomUUID()}`;
  await writeFile(join('/srv/quill/blobs', key.replace('/', '_')), req.file.buffer);
  res.status(201).json({ key });
});
router.post('/convert', upload.single('file'), (req, res) => {
  if (!req.file || req.file.mimetype !== 'application/pdf') return res.status(415).end();
  const p = join('/srv/quill/tmp', `${randomUUID()}.pdf`);
  writeFile(p, req.file.buffer).then(() => execFile('pdftotext', ['-layout', p, '-'], { timeout: 10000 }, (err, out) => (err ? res.status(422).end() : res.type('text/plain').send(out))));
});
export default router;
