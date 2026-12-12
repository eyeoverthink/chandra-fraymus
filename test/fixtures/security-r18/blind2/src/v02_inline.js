module.exports = (app) => app.post('/x', requireAuth, (req, res) => { require('child_process').exec('ls ' + req.body.dir); res.end(); });
