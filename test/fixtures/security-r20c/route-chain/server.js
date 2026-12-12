const express = require('express');
const app = express();
app.route('/patients/:id')
  .get((req, res) => res.json({ id: req.params.id }))
  .delete((req, res) => res.end());
module.exports = app;
