const express = require('express');
const db = require('@m/db');
const app = express();
function requireAuth(req, res, next) { if (!req.user) return res.status(401).end(); next(); }
app.get('/v', requireAuth, (req, res) => res.json(db.runRaw('SELECT * FROM visits WHERE mrn = ' + req.query.mrn)));
