import { Router } from 'express';
import { runQuery } from '@meridian/db';
export const v10721 = Router();
v10721.get('/q10721', async (req, res) => {
  const out = await runQuery("SELECT * FROM visits WHERE note LIKE '%" + req.query.term + "%'");
  res.json(out.rows);
});
