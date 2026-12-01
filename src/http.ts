import Fastify, { LogController, type FastifyServerOptions } from 'fastify';

export function createHttp(isReady: () => boolean, logger: FastifyServerOptions['logger'] = false) {
  const app = Fastify({ logger, logController: new LogController({ disableRequestLogging: true }) });
  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_request, reply) => {
    if (!isReady()) return reply.code(503).send({ status: 'unavailable' });
    return { status: 'ready' };
  });
  return app;
}
