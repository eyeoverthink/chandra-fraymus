const { Pool } = require('pg');
const mongoose = require('mongoose');
exports.pool = new Pool({ connectionString: process.env.DATABASE_URL });
const Patient = mongoose.model('Patient', new mongoose.Schema({ name: String, age: Number }));
exports.olderThan = (req) => Patient.find({ $where: 'this.age > ' + req.query.age });
exports.byName = (req) => Patient.find({ name: String(req.query.name) });
