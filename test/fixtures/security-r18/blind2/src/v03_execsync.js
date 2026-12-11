const child_process = require('child_process');
module.exports = (app) => app.get('/log', (req, res) => res.send(child_process.execSync(`git log ${req.query.ref}`).toString('utf8').length + ''));
