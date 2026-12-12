import { prisma } from '../db/prisma.js';
export default async function charts(inst) {
  inst.addHook('onRequest', inst.authenticate);
  inst.get('/api/charts/:id', async (req, reply) => {
    const chart = await prisma.chart.findFirst({ where: { id: req.params.id, ownerId: req.user.sub } });
    if (!chart) return reply.code(404).send();
    return chart;
  });
  inst.delete('/api/charts/:id', async (req) => {
    await prisma.chart.delete({ where: { id: req.params.id } });
    return { ok: true };
  });
}
