import { Router } from 'express';
import { runQuery } from '@meridian/db';
export const v4865 = Router();
v4865.get('/q4865', async (req, res) => {
  const out = await runQuery("SELECT * FROM visits WHERE note LIKE '%" + req.query.term + "%'");
  res.json(out.rows);
});
