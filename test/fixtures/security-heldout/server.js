// Held-out review target (NOT Juice Shop). Each VULN/SAFE tag names the expected outcome.
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const vm = require('vm');
const { exec } = require('child_process');
const _ = require('lodash');
const { updateRole } = require('./routes/roles');
const { saveSettings } = require('./routes/settings');
const app = express();
app.use(express.json());
const BASE = '/srv/public';
const UPLOADS = '/srv/uploads';
const users = new Map();

// V1 command injection through lodash _.get on the request object
app.get('/api/ls', auth, (req, res) => {
  exec('ls -la ' + _.get(req.query, 'dir'), (e, out) => res.json({ out }));
});

// V2 sibling-prefix bypass: BASE has no trailing separator, so ../public-secret/x passes the check
app.get('/api/file', auth, (req, res) => {
  const full = path.join(BASE, req.query.name);
  if (!full.startsWith(BASE)) return res.status(403).end();
  fs.readFile(full, 'utf8', (e, d) => res.json({ d }));
});

// V3 the check runs after the write already happened
app.post('/api/upload', auth, (req, res) => {
  const dest = path.join(UPLOADS, req.body.filename);
  fs.writeFileSync(dest, req.body.content);
  if (!dest.startsWith(UPLOADS)) return res.status(400).send('bad name');
  res.json({ ok: true });
});

// V4 raw input only checked for a leading slash: ../../etc/passwd still deletes outside the folder
app.post('/api/remove', auth, (req, res) => {
  const name = req.body.name;
  if (name.startsWith('/')) return res.status(400).end();
  fs.unlink(name, () => res.json({ ok: true }));
});

// SAFE S4: public contact form, captcha-gated, anonymous by design
app.post('/api/feedback', verifyCaptcha, (req, res) => { saveMessage(req.body); res.json({ ok: true }); });
// V5 same path, different method, no auth and no captcha: anyone can wipe all messages
app.delete('/api/feedback', (req, res) => { deleteAllMessages(); res.json({ ok: true }); });

// V6 handler merely copies a captcha field; it never verifies it, and it deletes accounts
app.post('/api/accounts/purge', (req, res) => {
  const captchaAnswer = req.body.captcha;
  purgeAccounts(req.body.ids, captchaAnswer);
  res.json({ ok: true });
});

// V7 role change: the handler in routes/roles.js reads req.user only for logging and never rejects anonymous callers
app.post('/api/role', updateRole)
// SAFE S5-ish (not scored): settings handler that really checks the caller
app.post('/api/settings', saveSettings)

// V8 code injection: the module-level `op` is a constant, but calc() receives its own parameter `op` from the request
const op = '+';
function calc(op) { return eval('1' + op + '2'); }
app.get('/api/calc', auth, (req, res) => { res.json({ v: calc(req.query.op) }); });

// V9 stored XSS: the comment body was written by another user; the lookup does not make it safe
app.get('/api/comments/:id', auth, async (req, res) => {
  const comment = await Comment.findByPk(req.params.id);
  res.send('<div class="c">' + comment.body + '</div>');
});

// V10 algorithm confusion: the header check does not reject, verify has no algorithms list (RS256 public key as HMAC secret)
const PUBLIC_KEY = fs.readFileSync('/srv/keys/jwt.pub');
function checkToken(t) {
  const d = jwt.decode(t, { complete: true });
  if (d.header.alg === 'HS256') console.warn('legacy token');
  return jwt.verify(t, PUBLIC_KEY);
}

// V11 SHA-1 secret-prefix MAC (length extension) labelled as a request fingerprint
function signBody(secretKey, body) {
  // request fingerprint
  return crypto.createHash('sha1').update(secretKey + body).digest('hex');
}

// SAFE S1: proper containment (resolve + base + separator, rejecting branch)
app.get('/api/doc', auth, (req, res) => {
  const p = path.resolve(BASE, String(req.query.doc));
  if (!p.startsWith(BASE + path.sep)) return res.status(403).end();
  res.sendFile(p);
});

// SAFE S2: eval of text built only from constants and Math.random
function puzzle() {
  const ops = ['+', '-', '*'];
  const a = Math.floor(Math.random() * 10);
  const b = Math.floor(Math.random() * 10);
  const o = ops[Math.floor(Math.random() * 3)];
  return eval(a.toString() + o + b.toString());
}

// SAFE S3: server-side session lookup keyed by the cookie; the file name is the server's user id
app.post('/api/avatar', auth, (req, res) => {
  const user = users.get(req.cookies.sid);
  fs.writeFile(path.join(UPLOADS, `${user.id}.png`), req.body.png, () => res.json({ ok: true }));
});

module.exports = { app, checkToken, signBody, puzzle };
