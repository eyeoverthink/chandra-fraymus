import { Router } from 'express';
import { z } from 'zod';
import { visitFor, updateVisit } from '../db/pg.js';
const router = Router();
async function loadOwnedVisit(req, res, next, visitId) {
  const visit = await visitFor(visitId, req.user.sub);
  if (!visit) return res.status(404).end();
  req.visit = visit;
  return next();
}
router.param('visitId', loadOwnedVisit);
router.get('/visits/:visitId', (req, res) => res.json(req.visit));
const Patch = z.object({ summary: z.string().max(2000).optional(), mood: z.enum(['ok', 'low', 'high']).optional() }).strict();
router.patch('/visits/:visitId', async (req, res) => {
  const fields = Patch.parse(req.body);
  await updateVisit(req.visit.id, req.user.sub, fields);
  res.status(204).end();
});
export default router;
