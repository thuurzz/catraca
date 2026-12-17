import type { PoolClient } from "pg";

export type CardValidationErrorCode = "invalid_card_number";

export type CardValidationResult =
  | {
      valid: true;
      cardNumber: string;
      last4: string;
    }
  | {
      valid: false;
      code: CardValidationErrorCode;
      message: string;
    };

export type GatewayDecision = "approved" | "declined";
export type GatewayDelayBand = "fast" | "slow";
export type ChargeStatus = "pending" | GatewayDecision;

export interface GatewayDelayConfig {
  fastMinMs: number;
  fastMaxMs: number;
  slowMinMs: number;
  slowMaxMs: number;
}

export interface CardDecisionPlan {
  last4: string;
  decision: GatewayDecision;
  delayBand: GatewayDelayBand;
  delayMs: number;
}

export interface SubmitChargeInput {
  referenceId: string;
  cardNumber: string;
}

export interface ChargeSubmission {
  chargeId: string;
  referenceId: string;
  cardLast4: string;
  status: "pending";
  decideAt: Date;
  createdAt: Date;
}

export interface ChargeState {
  chargeId: string;
  referenceId: string;
  cardLast4: string;
  status: ChargeStatus;
  decideAt: Date;
  resolvedAt: Date | null;
  createdAt: Date;
}

export interface PaymentDecisionEvent {
  chargeId: string;
  referenceId: string;
  decision: GatewayDecision;
  resolvedAt: Date;
}

export type PaymentDecisionHandler = (
  event: PaymentDecisionEvent
) => Promise<void>;

export interface PaymentGateway {
  validateCard(cardNumber: unknown): CardValidationResult;
  submitCharge(
    input: SubmitChargeInput,
    dbClient?: PoolClient
  ): Promise<ChargeSubmission>;
  getChargeByReference(referenceId: string): Promise<ChargeState | null>;
  getChargeById(chargeId: string): Promise<ChargeState | null>;
  resolveDueCharges(now?: Date): Promise<PaymentDecisionEvent[]>;
  registerDecisionHandler(handler: PaymentDecisionHandler): void;
}

export interface CreateGatewayOptions {
  delayConfig?: Partial<GatewayDelayConfig>;
  randomFn?: () => number;
  gatewayMode?: string;
  onCallbackError?: (error: unknown, event: PaymentDecisionEvent) => void;
}
