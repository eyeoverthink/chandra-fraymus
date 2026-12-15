import { Router } from 'express';
import { runQuery } from '@meridian/db';
export const v479 = Router();
v479.get('/q479', async (req, res) => {
  const out = await runQuery("SELECT * FROM visits WHERE note LIKE '%" + req.query.term + "%'");
  res.json(out.rows);
});
