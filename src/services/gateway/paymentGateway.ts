import crypto from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { config } from "../../config";
import { validateCardNumber } from "./cardValidation";
import { normalizeDelayConfig, resolveCardDecisionPlan } from "./rules";
import type {
  CardValidationResult,
  ChargeState,
  ChargeStatus,
  ChargeSubmission,
  CreateGatewayOptions,
  GatewayDecision,
  GatewayDelayConfig,
  PaymentDecisionEvent,
  PaymentDecisionHandler,
  PaymentGateway,
  SubmitChargeInput,
} from "./types";

interface ChargeInsertRow extends QueryResultRow {
  id: string;
  reference_id: string;
  card_last4: string;
  status: "pending";
  decide_at: Date | string;
  created_at: Date | string;
}

interface ChargeSelectRow extends QueryResultRow {
  id: string;
  reference_id: string;
  card_last4: string;
  status: ChargeStatus;
  decide_at: Date | string;
  resolved_at: Date | string | null;
  created_at: Date | string;
}

interface ResolvedChargeRow extends QueryResultRow {
  id: string;
  reference_id: string;
  status: GatewayDecision;
  decide_at: Date | string;
  resolved_at: Date | string;
}

interface UndeliveredChargeRow extends QueryResultRow {
  id: string;
  reference_id: string;
  status: GatewayDecision;
  resolved_at: Date | string;
}

interface ExistsRow extends QueryResultRow {
  has_pending: boolean;
}

function toChargeState(row: ChargeSelectRow): ChargeState {
  return {
    chargeId: row.id,
    referenceId: row.reference_id,
    cardLast4: row.card_last4.trim(),
    status: row.status,
    decideAt: new Date(row.decide_at),
    resolvedAt: row.resolved_at ? new Date(row.resolved_at) : null,
    createdAt: new Date(row.created_at),
  };
}

export class SimulatedPaymentGateway implements PaymentGateway {
  private readonly pool: Pool;
  private readonly delayConfig: GatewayDelayConfig;
  private readonly randomFn: () => number;
  private readonly onCallbackError?: (
    error: unknown,
    event: PaymentDecisionEvent
  ) => void;
  private decisionHandler: PaymentDecisionHandler | null = null;

  constructor(pool: Pool, options: CreateGatewayOptions = {}) {
    const gatewayMode = options.gatewayMode ?? config.gatewayMode;
    if (gatewayMode !== "simulated") {
      throw new Error(
        `Modo de gateway não suportado: "${gatewayMode}". Apenas GATEWAY_MODE="simulated" é suportado neste MVP.`
      );
    }

    this.pool = pool;
    this.delayConfig = normalizeDelayConfig({
      fastMinMs: options.delayConfig?.fastMinMs ?? config.gatewayFastMinMs,
      fastMaxMs: options.delayConfig?.fastMaxMs ?? config.gatewayFastMaxMs,
      slowMinMs: options.delayConfig?.slowMinMs ?? config.gatewaySlowMinMs,
      slowMaxMs: options.delayConfig?.slowMaxMs ?? config.gatewaySlowMaxMs,
    });
    this.randomFn = options.randomFn ?? Math.random;
    this.onCallbackError = options.onCallbackError;
  }

  public validateCard(cardNumber: unknown): CardValidationResult {
    return validateCardNumber(cardNumber);
  }

  public async submitCharge(
    input: SubmitChargeInput,
    dbClient?: PoolClient
  ): Promise<ChargeSubmission> {
    const plan = resolveCardDecisionPlan(
      input.cardNumber,
      this.delayConfig,
      this.randomFn
    );

    if (
      typeof input.referenceId !== "string" ||
      input.referenceId.trim() === ""
    ) {
      throw new Error("referenceId é obrigatório para submeter uma cobrança.");
    }

    const chargeId = `chg_${crypto.randomBytes(8).toString("hex")}`;
    const executor = dbClient ?? this.pool;

    const result = await executor.query<ChargeInsertRow>(
      `INSERT INTO payment_charges (
         id,
         reference_id,
         card_last4,
         planned_decision,
         status,
         decide_at
       )
       VALUES (
         $1,
         $2,
         $3,
         $4,
         'pending',
         NOW() + ($5 * INTERVAL '1 millisecond')
       )
       RETURNING id, reference_id, card_last4, status, decide_at, created_at`,
      [chargeId, input.referenceId, plan.last4, plan.decision, plan.delayMs]
    );

    const row = result.rows[0];
    return {
      chargeId: row.id,
      referenceId: row.reference_id,
      cardLast4: row.card_last4.trim(),
      status: "pending",
      decideAt: new Date(row.decide_at),
      createdAt: new Date(row.created_at),
    };
  }

  public async resolveDueCharges(now?: Date): Promise<PaymentDecisionEvent[]> {
    const updateResult =
      now !== undefined
        ? await this.pool.query<ResolvedChargeRow>(
            `UPDATE payment_charges
                SET status = planned_decision,
                    resolved_at = NOW()
              WHERE id IN (
                SELECT id
                  FROM payment_charges
                 WHERE status = 'pending'
                   AND decide_at <= $1
                 ORDER BY decide_at ASC
                 FOR UPDATE SKIP LOCKED
              )
             RETURNING id, reference_id, status, decide_at, resolved_at`,
            [now]
          )
        : await this.pool.query<ResolvedChargeRow>(
            `UPDATE payment_charges
                SET status = planned_decision,
                    resolved_at = NOW()
              WHERE id IN (
                SELECT id
                  FROM payment_charges
                 WHERE status = 'pending'
                   AND decide_at <= NOW()
                 ORDER BY decide_at ASC
                 FOR UPDATE SKIP LOCKED
              )
             RETURNING id, reference_id, status, decide_at, resolved_at`
          );

    const resolvedEvents: PaymentDecisionEvent[] = updateResult.rows.map(
      (row) => ({
        chargeId: row.id,
        referenceId: row.reference_id,
        decision: row.status,
        resolvedAt: new Date(row.resolved_at),
      })
    );

    if (this.decisionHandler) {
      await this.deliverPendingCallbacks(this.decisionHandler);
    }

    return resolvedEvents;
  }

  public async getChargeByReference(
    referenceId: string
  ): Promise<ChargeState | null> {
    await this.resolveDueCharges();

    const result = await this.pool.query<ChargeSelectRow>(
      `SELECT id, reference_id, card_last4, status, decide_at, resolved_at, created_at
         FROM payment_charges
        WHERE reference_id = $1`,
      [referenceId]
    );

    if (result.rows.length === 0) {
      return null;
    }

    return toChargeState(result.rows[0]);
  }

  public async getChargeById(chargeId: string): Promise<ChargeState | null> {
    await this.resolveDueCharges();

    const result = await this.pool.query<ChargeSelectRow>(
      `SELECT id, reference_id, card_last4, status, decide_at, resolved_at, created_at
         FROM payment_charges
        WHERE id = $1`,
      [chargeId]
    );

    if (result.rows.length === 0) {
      return null;
    }

    return toChargeState(result.rows[0]);
  }

  public registerDecisionHandler(handler: PaymentDecisionHandler): void {
    this.decisionHandler = handler;
  }

  private async deliverPendingCallbacks(
    handler: PaymentDecisionHandler
  ): Promise<void> {
    const check = await this.pool.query<ExistsRow>(
      `SELECT EXISTS (
         SELECT 1
           FROM payment_charges
          WHERE status <> 'pending'
            AND callback_delivered_at IS NULL
       ) AS has_pending`
    );

    if (!check.rows[0]?.has_pending) {
      return;
    }

    const failedIds: string[] = [];
    const client = await this.pool.connect();

    try {
      while (true) {
        await client.query("BEGIN");

        const claimResult =
          failedIds.length === 0
            ? await client.query<UndeliveredChargeRow>(
                `SELECT id, reference_id, status, resolved_at
                   FROM payment_charges
                  WHERE status <> 'pending'
                    AND callback_delivered_at IS NULL
                  ORDER BY resolved_at ASC, id ASC
                  LIMIT 1
                    FOR UPDATE SKIP LOCKED`
              )
            : await client.query<UndeliveredChargeRow>(
                `SELECT id, reference_id, status, resolved_at
                   FROM payment_charges
                  WHERE status <> 'pending'
                    AND callback_delivered_at IS NULL
                    AND NOT (id = ANY($1::text[]))
                  ORDER BY resolved_at ASC, id ASC
                  LIMIT 1
                    FOR UPDATE SKIP LOCKED`,
                [failedIds]
              );

        if (claimResult.rows.length === 0) {
          await client.query("COMMIT");
          break;
        }

        const row = claimResult.rows[0];
        const event: PaymentDecisionEvent = {
          chargeId: row.id,
          referenceId: row.reference_id,
          decision: row.status,
          resolvedAt: new Date(row.resolved_at),
        };

        try {
          await handler(event);
          await client.query(
            `UPDATE payment_charges
                SET callback_delivered_at = NOW()
              WHERE id = $1`,
            [row.id]
          );
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK");
          failedIds.push(row.id);
          this.onCallbackError?.(err, event);
        }
      }
    } finally {
      client.release();
    }
  }
}

export function createSimulatedPaymentGateway(
  pool: Pool,
  options?: CreateGatewayOptions
): PaymentGateway {
  return new SimulatedPaymentGateway(pool, options);
}
