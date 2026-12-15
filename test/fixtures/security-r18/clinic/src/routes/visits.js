const router = require('express').Router();
const fs = require('fs');
const path = require('path');
const { exec, execFile } = require('child_process');
const axios = require('axios');
const { pool } = require('../lib/db');
const SCANS = path.join(__dirname, '..', '..', 'scans');
const TABLE = 'visits';

router.get('/search', async (req, res) => {
  const term = req.body.q || req.query.q;
  let sql = "SELECT * FROM visits WHERE summary ILIKE '%";
  sql += term + "%' ORDER BY seen_at DESC";
  res.json((await pool.query(sql)).rows);
});

router.get('/recent', async (req, res) => {
  res.json((await pool.query(`SELECT * FROM ${TABLE} WHERE clinic_id = $1 LIMIT 50`, [req.query.clinic])).rows);
});

router.post('/:id/render', (req, res) => {
  const { template } = req.body;
  exec(`wkhtmltopdf --title "${template}" visit.html out.pdf`, (e) => res.json({ ok: !e }));
});

router.post('/:id/thumbnail', (req, res) => {
  const name = path.basename(String(req.body.file));
  execFile('convert', [path.join(SCANS, name), '-resize', '200x200', 'thumb.png'], (e) => res.json({ ok: !e }));
});

router.get('/:id/scan', (req, res) => {
  const wanted = req.query.image;
  if (wanted.indexOf('..') !== -1) console.warn('odd path requested', wanted);
  fs.createReadStream(path.join(SCANS, wanted)).pipe(res);
});

router.get('/:id/scan-safe', (req, res) => {
  const full = path.resolve(SCANS, String(req.query.image));
  if (!full.startsWith(SCANS + path.sep)) return res.status(400).end();
  res.sendFile(full);
});

router.post('/:id/notify', async (req, res) => {
  const hook = req.body.callback;
  const r = await axios.post(hook, { visit: req.params.id });
  res.json({ status: r.status });
});

router.get('/drug-label', async (req, res) => {
  const r = await axios.get('https://api.fda.gov/drug/label.json', { params: { search: req.query.q, limit: 1 } });
  res.json(r.data);
});

router.post('/dose-calc', (req, res) => {
  const calc = new Function('weightKg', 'return ' + req.body.formula);
  res.json({ dose: calc(Number(req.body.weight)) });
});

module.exports = router;
