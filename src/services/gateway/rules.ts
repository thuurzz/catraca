import { InvalidCardNumberError, validateCardNumber } from "./cardValidation";
import type {
  CardDecisionPlan,
  GatewayDecision,
  GatewayDelayBand,
  GatewayDelayConfig,
} from "./types";

export const DEFAULT_GATEWAY_DELAY_CONFIG: GatewayDelayConfig = {
  fastMinMs: 2100,
  fastMaxMs: 4000,
  slowMinMs: 31000,
  slowMaxMs: 38000,
};

export function normalizeDelayConfig(
  delayConfig?: Partial<GatewayDelayConfig>
): GatewayDelayConfig {
  const resolved: GatewayDelayConfig = {
    fastMinMs: delayConfig?.fastMinMs ?? DEFAULT_GATEWAY_DELAY_CONFIG.fastMinMs,
    fastMaxMs: delayConfig?.fastMaxMs ?? DEFAULT_GATEWAY_DELAY_CONFIG.fastMaxMs,
    slowMinMs: delayConfig?.slowMinMs ?? DEFAULT_GATEWAY_DELAY_CONFIG.slowMinMs,
    slowMaxMs: delayConfig?.slowMaxMs ?? DEFAULT_GATEWAY_DELAY_CONFIG.slowMaxMs,
  };

  validateDelayRange("fast", resolved.fastMinMs, resolved.fastMaxMs);
  validateDelayRange("slow", resolved.slowMinMs, resolved.slowMaxMs);

  return resolved;
}

function validateDelayRange(
  band: GatewayDelayBand,
  minMs: number,
  maxMs: number
): void {
  if (
    !Number.isFinite(minMs) ||
    !Number.isFinite(maxMs) ||
    minMs < 0 ||
    maxMs < minMs
  ) {
    throw new RangeError(
      `Configuração de atraso inválida para faixa "${band}": minMs=${minMs}, maxMs=${maxMs} (esperado 0 <= minMs <= maxMs).`
    );
  }
}

function pickDelayMs(
  minMs: number,
  maxMs: number,
  randomFn: () => number
): number {
  const raw = randomFn();
  const normalized = Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 1) : 0;
  const computed = Math.floor(minMs + normalized * (maxMs - minMs + 1));
  return Math.min(maxMs, Math.max(minMs, computed));
}

export function resolveCardDecisionPlan(
  cardNumber: string,
  delayConfig?: Partial<GatewayDelayConfig>,
  randomFn: () => number = Math.random
): CardDecisionPlan {
  const validation = validateCardNumber(cardNumber);
  if (!validation.valid) {
    throw new InvalidCardNumberError(validation.message);
  }

  const normalizedConfig = normalizeDelayConfig(delayConfig);
  const { last4 } = validation;

  let decision: GatewayDecision;
  let delayBand: GatewayDelayBand;

  switch (last4) {
    case "0001":
      decision = "approved";
      delayBand = "fast";
      break;
    case "0002":
      decision = "declined";
      delayBand = "fast";
      break;
    case "0003":
      decision = "approved";
      delayBand = "slow";
      break;
    case "0004":
      decision = "declined";
      delayBand = "slow";
      break;
    default:
      decision = "declined";
      delayBand = "fast";
      break;
  }

  const minMs =
    delayBand === "fast"
      ? normalizedConfig.fastMinMs
      : normalizedConfig.slowMinMs;
  const maxMs =
    delayBand === "fast"
      ? normalizedConfig.fastMaxMs
      : normalizedConfig.slowMaxMs;

  return {
    last4,
    decision,
    delayBand,
    delayMs: pickDelayMs(minMs, maxMs, randomFn),
  };
}
