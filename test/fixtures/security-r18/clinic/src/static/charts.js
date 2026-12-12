/*! chart.js v4.4.0 | MIT License | https://www.chartjs.org */

module.exports = (app) => app.get('/charts/title', (req, res) => {
  res.send('<title>' + req.query.t + '</title>');
});
