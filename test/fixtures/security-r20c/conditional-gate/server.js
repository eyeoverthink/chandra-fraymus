const express = require('express');
const app = express();
function requireAuth(req, res, next) { if (!req.user) return res.status(401).end(); next(); }
if (process.env.ENABLE_AUTH) app.use(requireAuth);
app.post('/records', (req, res) => res.end());
module.exports = app;
