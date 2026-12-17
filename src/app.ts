import Fastify, { FastifyInstance } from "fastify";
import { loadSession, organizerPrefixGuard } from "./middleware/auth";
import { authRoutes } from "./routes/auth";
import { checkinRoutes } from "./routes/checkin";
import { eventRoutes } from "./routes/events";
import { healthRoutes } from "./routes/health";
import { partnerRoutes } from "./routes/partner";
import { ticketRoutes } from "./routes/tickets";
import { PaymentGateway, registerGateway } from "./services/gateway";
import { applyGatewayDecision } from "./services/tickets";

export interface BuildAppOptions {
  logger?: boolean;
  startGatewayWorker?: boolean;
  gateway?: PaymentGateway;
  registerTicketDecisionHandler?: boolean;
}

export function buildApp(options: BuildAppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? true,
  });

  registerGateway(app, {
    gateway: options.gateway,
    startGatewayWorker: options.startGatewayWorker,
  });

  if (options.registerTicketDecisionHandler ?? !options.gateway) {
    app.gateway.registerDecisionHandler(async (decisionEvent) => {
      await applyGatewayDecision(decisionEvent);
    });
  }

  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => {
      try {
        const params = new URLSearchParams(body as string);
        const parsed: Record<string, string> = {};
        for (const [key, value] of params.entries()) {
          parsed[key] = value;
        }
        done(null, parsed);
      } catch (err) {
        done(err as Error, undefined);
      }
    }
  );

  // Hooks globais de F2 (Contas e Acesso):
  // 1. Resolve sessão (popula request.auth e request.account), ignorando /health e /api/partner/*
  // 2. Guarda de prefixo /organizer (Camada 1 de isolamento R13)
  app.addHook("onRequest", loadSession);
  app.addHook("onRequest", organizerPrefixGuard);

  app.register(healthRoutes);
  app.register(authRoutes);
  app.register(eventRoutes);
  app.register(checkinRoutes);
  app.register(ticketRoutes);
  app.register(partnerRoutes);

  return app;
}
