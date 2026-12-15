const express = require('express');
const path = require('path');
const fs = require('fs');
const { exec, execFile } = require('child_process');
const axios = require('axios');
const _ = require('lodash');
const { findPatient, findPatientSafe, pool } = require('../db');
const { requireAuth } = require('../auth');
const router = express.Router();
const UPLOADS = '/srv/uploads';
const ALLOWED_NEXT = new Set(['/home', '/appointments']);
router.get('/patients/:id/records', async (req, res) => { // V-NOAUTH-PHI
  res.json(await findPatient(req.params.id));
});
router.get('/patients/:id', requireAuth, async (req, res) => res.json(await findPatientSafe(req.params.id)));
router.get('/search', requireAuth, async (req, res) => {
  const { term: t } = req.query;
  const sql = "SELECT id, name FROM patients WHERE name LIKE '%" + t + "%'";
  const r = await pool.query(sql); // V-SQL-ALIAS
  res.json(r.rows);
});
router.post('/scan-convert', requireAuth, (req, res) => {
  exec(`convert /srv/in/${req.body.file} /srv/out/x.pdf`, () => res.end()); // V-CMDI
});
router.post('/scan-convert2', requireAuth, (req, res) => {
  execFile('convert', ['/srv/in/' + path.basename(req.body.file), '/srv/out/x.pdf'], () => res.end()); // C-EXECFILE
});
router.get('/files/:name', requireAuth, (req, res) => res.sendFile(path.join(UPLOADS, req.params.name))); // V-PATH
router.get('/files2/:name', requireAuth, (req, res) => res.sendFile(path.basename(req.params.name), { root: UPLOADS })); // C-PATH
router.get('/fetch-lab', requireAuth, async (req, res) => res.json((await axios.get(req.query.url)).data)); // V-SSRF
router.get('/go', (req, res) => res.redirect(req.query.next)); // V-REDIRECT
router.get('/go2', (req, res) => { const n = String(req.query.next); if (ALLOWED_NEXT.has(n)) return res.redirect(n); res.redirect('/home'); }); // C-REDIRECT
router.get('/echo', (req, res) => res.send(`<p>Results for ${req.query.q}</p>`)); // V-XSS
router.get('/echo2', (req, res) => res.send(`<p>Results for ${escapeHtml(req.query.q)}</p>`)); // C-XSS
router.post('/prefs', requireAuth, (req, res) => { const prefs = {}; _.merge(prefs, req.body); res.json(prefs); }); // V-PROTO
router.post('/calc', requireAuth, (req, res) => { const body = req.body; const fn = new Function('return ' + body.formula); res.json({ v: fn() }); }); // V-CODEI
router.post('/calc2', requireAuth, (req, res) => { const fn = new Function('a', 'b', 'return a + b'); res.json({ v: fn(1, 2) }); }); // C-FUNC-CONST
// exec(req.body.cmd) is what the old version did; never again  C-COMMENT
function escapeHtml(s) { return String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';'); }
module.exports = router;
