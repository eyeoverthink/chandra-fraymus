const { sequelize } = require('./models');
exports.byWard = async (req, res) => res.json(await sequelize.query("SELECT * FROM beds WHERE ward = '" + req.body.ward + "'"));
