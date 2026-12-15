const Router = require('@koa/router'); const router = new Router();
router.get('/hello', (ctx) => { ctx.type = 'html'; ctx.body = '<p>Hi ' + ctx.query.who + '</p>'; });
module.exports = router;
