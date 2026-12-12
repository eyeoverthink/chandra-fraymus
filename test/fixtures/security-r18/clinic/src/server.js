const express = require('express');
const path = require('path');
const { pool } = require('./lib/db');
const { requireClinician } = require('./lib/guard');
const visits = require('./routes/visits');
const app = express();
app.use(express.json());
app.use('/api/visits', requireClinician, visits);

// patient lookup by medical record number
app.get('/api/patients/lookup', requireClinician, async (req, res) => {
  const rows = await pool.query(`SELECT id, name, dob FROM patients WHERE mrn = '${req.query.mrn}'`);
  res.json(rows.rows);
});

app.get('/api/patients/:id', requireClinician, async (req, res) => {
  const rows = await pool.query('SELECT id, name FROM patients WHERE id = $1', [req.params.id]);
  res.json(rows.rows[0] || null);
});


app.delete('/api/patients/:id/allergies', async (req, res) => {
  await pool.query('DELETE FROM allergies WHERE patient_id = $1', [req.params.id]);
  res.sendStatus(204);
});

app.post('/api/patients/:id/notes', requireClinician, async (req, res) => {
  await pool.query('INSERT INTO notes (patient_id, body) VALUES ($1, $2)', [req.params.id, req.body.body]);
  res.sendStatus(201);
});

app.get('/portal/welcome', (req, res) => {
  const who = req.query.patientName;
  res.send('<main><h2>Welcome back, ' + who + '</h2></main>');
});

app.get('/portal/echo', (req, res) => res.json({ youSent: req.query }));

app.get('/auth/after-login', (req, res) => {
  const dest = req.query.continue;
  res.redirect(dest);
});
app.get('/auth/logout', (req, res) => res.redirect('/login?bye=1'));

app.listen(process.env.PORT || 3000, '127.0.0.1');
module.exports = app;
