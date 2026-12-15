import { Router } from 'express';
import { db, comments, profiles } from '../repos/index.js';

const router = Router();
const SORT_COLUMNS = new Map([['date', 'created_at'], ['title', 'title']]);

// V13: stored XSS: the comment body was written by another user
router.get('/comments/:id', async (req, res) => {
  const comment = await comments.findById(req.params.id);
  res.send(`<article><h2>${comment.author}</h2><div>${comment.body}</div></article>`);
});

// V12: second-order SQL injection: the handle was chosen by its owner at sign-up
router.get('/profiles/:id/posts', async (req, res) => {
  const profile = await profiles.findOne({ id: req.params.id });
  const rows = await db.query(`SELECT * FROM posts WHERE author_handle = '${profile.handle}' ORDER BY created_at DESC`);
  res.json(rows.rows);
});

// S6 (safe): the ORDER BY column comes from a constant map, never from the request
router.get('/posts', async (req, res) => {
  const col = SORT_COLUMNS.get(String(req.query.sort)) || 'created_at';
  const rows = await db.query(`SELECT * FROM posts ORDER BY ${col} DESC LIMIT 50`);
  res.json(rows.rows);
});
export default router;
