const express = require('express');
const app = express();
app.use(express.json());
app.use((req, res, next) => { res.set('Access-Control-Allow-Origin', req.headers.origin); res.set('Access-Control-Allow-Credentials', 'true'); next(); }); // V-CORS
app.use('/api', require('./routes/patients'));
app.use('/api/account', require('./routes/account').router);
app.set('view engine', 'ejs');
app.get('/profile', (req, res) => res.render('profile', { bio: req.query.bio }));
module.exports = app;
