import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { config } from "../../config";
import { pool } from "../../db/pool";
import { createSimulatedPaymentGateway } from "./paymentGateway";
import type { PaymentGateway } from "./types";

declare module "fastify" {
  interface FastifyInstance {
    gateway: PaymentGateway;
  }
}

export interface GatewayWorkerOptions {
  pollIntervalMs?: number;
  logger?: Pick<FastifyBaseLogger, "error" | "info" | "debug">;
}

export class GatewayWorker {
  private readonly gateway: PaymentGateway;
  private readonly pollIntervalMs: number;
  private readonly logger?: Pick<FastifyBaseLogger, "error" | "info" | "debug">;
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlightTick: Promise<void> | null = null;

  constructor(gateway: PaymentGateway, options: GatewayWorkerOptions = {}) {
    this.gateway = gateway;
    this.pollIntervalMs = options.pollIntervalMs ?? config.gatewayPollIntervalMs;
    this.logger = options.logger;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.scheduleNext(0);
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlightTick !== null) {
      await this.inFlightTick;
    }
  }

  private scheduleNext(delayMs: number): void {
    if (!this.running) {
      return;
    }

    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runTick();
    }, delayMs);
    this.timer.unref();
  }

  private async runTick(): Promise<void> {
    if (!this.running) {
      return;
    }

    const tickPromise = (async () => {
      try {
        await this.gateway.resolveDueCharges();
      } catch (err) {
        this.logger?.error({ err }, "Erro no tick do GatewayWorker");
      } finally {
        this.inFlightTick = null;
        if (this.running) {
          this.scheduleNext(this.pollIntervalMs);
        }
      }
    })();

    this.inFlightTick = tickPromise;
    await tickPromise;
  }
}

export interface RegisterGatewayOptions {
  gateway?: PaymentGateway;
  startGatewayWorker?: boolean;
  pollIntervalMs?: number;
}

export function registerGateway(
  app: FastifyInstance,
  options: RegisterGatewayOptions = {}
): { gateway: PaymentGateway; worker: GatewayWorker } {
  const gateway =
    options.gateway ??
    createSimulatedPaymentGateway(pool, {
      onCallbackError: (err, event) => {
        app.log.error(
          {
            err,
            chargeId: event.chargeId,
            referenceId: event.referenceId,
          },
          "Erro ao entregar decisão de pagamento ao handler"
        );
      },
    });

  const worker = new GatewayWorker(gateway, {
    pollIntervalMs: options.pollIntervalMs ?? config.gatewayPollIntervalMs,
    logger: app.log,
  });

  app.decorate("gateway", gateway);

  app.addHook("onReady", async () => {
    if (options.startGatewayWorker !== false) {
      worker.start();
    }
  });

  app.addHook("onClose", async () => {
    await worker.stop();
  });

  return { gateway, worker };
}
