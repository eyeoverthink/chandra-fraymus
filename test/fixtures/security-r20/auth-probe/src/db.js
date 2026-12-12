const { Pool } = require('pg');
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
async function findPatient(id) {
  const r = await pool.query('SELECT * FROM patients WHERE id = ' + id); // V-SQL-XFILE
  return r.rows[0];
}
async function findPatientSafe(id) {
  const r = await pool.query(`SELECT * FROM patients WHERE id = $1`, [id]); // C-SQL-PARAM
  return r.rows[0];
}
module.exports = { pool, findPatient, findPatientSafe };
