const express = require('express');
const crypto = require('crypto');
const https = require('https');
const User = require('../models/user');
const { requireAuth } = require('../auth');
const router = express.Router();
router.use(requireAuth);
router.post('/login-lookup', async (req, res) => res.json(await User.findOne({ email: req.body.email, password: req.body.password }))); // V-NOSQL
router.post('/pw', (req, res) => { const h = crypto.createHash('md5').update(req.body.password).digest('hex'); res.json({ h }); }); // V-WEAKHASH
router.get('/etag', (req, res) => res.set('ETag', crypto.createHash('sha256').update('v2').digest('hex')).end()); // C-SHA256
const agent = new https.Agent({ rejectUnauthorized: false }); // V-TLS
router.get('/me', (req, res) => res.json(req.user)); // C-ROUTER-USE-AUTH
module.exports = { router, agent };
