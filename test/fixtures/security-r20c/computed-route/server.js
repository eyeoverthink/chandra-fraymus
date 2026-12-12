const express = require('express');
const app = express();
const ROUTES = [{ method: 'get', path: '/patients/:id', h: (req, res) => res.json({}) }];
for (const r of ROUTES) app[r.method](r.path, r.h);
module.exports = app;
