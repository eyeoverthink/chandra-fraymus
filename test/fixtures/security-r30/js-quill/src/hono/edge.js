import { Hono } from 'hono';
import { jwt } from 'hono/jwt';
const app = new Hono();
app.use('/api/*', (c, next) => jwt({ secret: c.env.JWT_SECRET })(c, next));
app.get('/api/visits/:id', async (c) => {
  const { results } = await c.env.DB.prepare('SELECT id, summary FROM visits WHERE id = ' + c.req.param('id')).all();
  return c.json(results[0] || null);
});
app.get('/api/me/visits/:id', async (c) => {
  const row = await c.env.DB.prepare('SELECT id, summary FROM visits WHERE id = ? AND owner_id = ?').bind(c.req.param('id'), c.get('jwtPayload').sub).first();
  return row ? c.json(row) : c.notFound();
});
export default app;
