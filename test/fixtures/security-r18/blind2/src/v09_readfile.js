const fs = require('fs');
module.exports = (app) => app.get('/files/*', requireAuth, (req, res) => fs.readFile('/srv/docs/' + req.params[0], (e, b) => res.end(b)));
