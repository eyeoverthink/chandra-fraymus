import { Hono } from 'hono';
import { jwt } from 'hono/jwt';
const app = new Hono();
app.use('/api/*', jwt({ secret: process.env.JWT_SECRET }));
app.get('/api/me/visits/:id', async (c) => {
  const row = await c.env.DB.prepare('SELECT id FROM visits WHERE id = ? AND owner_id = ?').bind(c.req.param('id'), c.get('jwtPayload').sub).first();
  return c.json(row);
});
app.delete('/api/visits/:id', async (c) => {
  await c.env.DB.prepare('DELETE FROM visits WHERE id = ?').bind(c.req.param('id')).run();
  return c.body(null, 204);
});
export default app;
