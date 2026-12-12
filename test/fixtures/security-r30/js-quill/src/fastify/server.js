import Fastify from 'fastify';
import fjwt from '@fastify/jwt';
import charts from './charts.js';
const app = Fastify({ logger: true });
app.register(fjwt, { secret: process.env.JWT_SECRET });
app.decorate('authenticate', async (req, reply) => { try { await req.jwtVerify(); } catch { reply.code(401).send(); } });
app.get('/api/public/status', async () => ({ ok: true }));
app.register(charts);
app.listen({ port: Number(process.env.PORT || 3000) });
