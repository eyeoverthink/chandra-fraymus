// fastify plugin
module.exports = async function reports(fastify) {
  fastify.get('/reports/by-clinic', async (request) => {
    const { rows } = await fastify.pg.query('SELECT * FROM reports WHERE clinic = ' + request.query.clinic);
    return rows;
  });
  fastify.get('/reports/:id', async (request) => (await fastify.pg.query('SELECT * FROM reports WHERE id = $1', [request.params.id])).rows);
};
