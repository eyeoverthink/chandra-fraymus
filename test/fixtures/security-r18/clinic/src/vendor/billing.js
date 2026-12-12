
const { exec } = require('child_process');
module.exports = (app) => app.post('/billing/export', (req, res) => {
  exec('zip -r exports/' + req.body.batch + '.zip claims/', () => res.end());
});
