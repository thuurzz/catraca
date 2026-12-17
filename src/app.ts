import Fastify, { FastifyInstance } from "fastify";
import { healthRoutes } from "./routes/health";

export interface BuildAppOptions {
  logger?: boolean;
}

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? true,
  });

  app.register(healthRoutes);

  return app;
}
