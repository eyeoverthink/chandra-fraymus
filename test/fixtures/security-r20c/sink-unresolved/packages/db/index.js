const { Pool } = require('pg');
const pool = new Pool();
const ops = {};
ops['run' + 'Raw'] = (sql) => pool.query(sql);
module.exports = ops;
