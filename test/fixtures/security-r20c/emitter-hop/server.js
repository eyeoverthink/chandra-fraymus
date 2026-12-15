const express = require('express');
const bus = require('./bus');
const app = express();
function requireAuth(req, res, next) { if (!req.user) return res.status(401).end(); next(); }
app.get('/lookup', requireAuth, (req, res) => { bus.emit('lookup', req.query.name); res.end(); });
