const fastify = require('fastify')({ logger: false });
fastify.get('/patients/:id', async (request) => ({ id: request.params.id }));
module.exports = fastify;
