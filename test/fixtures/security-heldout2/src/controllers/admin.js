import { users, notes, projects } from '../repos/index.js';
import { verifyJwt } from '../auth/jwt.js';

// V7: only checks that SOME Authorization header was sent; never verifies it
export async function setRole(req, res) {
  const token = req.headers.authorization;
  if (!token) return res.status(401).json({ error: 'login required' });
  await users.setRole(req.params.id, String(req.body.role));
  res.json({ ok: true });
}

// S3 (safe): verifies the token and rejects when it does not verify
export async function createNote(req, res) {
  const user = await verifyJwt(req.headers.authorization);
  if (!user) return res.status(401).json({ error: 'login required' });
  res.status(201).json(await notes.create(user.id, String(req.body.text)));
}

export async function deleteProject(req, res) {
  await projects.remove(req.params.id);
  res.status(204).end();
}
