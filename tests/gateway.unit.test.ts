import type { Pool } from "pg";
import { describe, expect, it, vi } from "vitest";
import { config } from "../src/config";
import {
  CARD_NUMBER_REGEX,
  createSimulatedPaymentGateway,
  DEFAULT_GATEWAY_DELAY_CONFIG,
  GatewayWorker,
  InvalidCardNumberError,
  isValidCardNumber,
  normalizeDelayConfig,
  PaymentGateway,
  resolveCardDecisionPlan,
  validateCardNumber,
} from "../src/services/gateway";

describe("F4 — Validação estrita de cartão (F4-CA01)", () => {
  it("aceita somente strings compostas por exatos 16 dígitos numéricos ASCII", () => {
    const validCards = [
      { card: "4000000000000001", last4: "0001" },
      { card: "4000000000000002", last4: "0002" },
      { card: "4000000000000003", last4: "0003" },
      { card: "4000000000000004", last4: "0004" },
      { card: "0000000000009999", last4: "9999" },
      { card: "9876543210123456", last4: "3456" },
    ];

    for (const { card, last4 } of validCards) {
      expect(CARD_NUMBER_REGEX.test(card)).toBe(true);
      expect(isValidCardNumber(card)).toBe(true);
      expect(validateCardNumber(card)).toEqual({
        valid: true,
        cardNumber: card,
        last4,
      });
    }
  });

  it("rejeita strings vazias, tamanhos diferentes de 16, caracteres não numéricos e tipos não-string", () => {
    const invalidInputs: unknown[] = [
      "",
      " ",
      "123",
      "400000000000001", // 15 dígitos
      "40000000000000001", // 17 dígitos
      "4000-0000-0000-0001", // hífens
      "4000 0000 0000 0001", // espaços internos
      " 4000000000000001", // espaço à esquerda
      "4000000000000001 ", // espaço à direita
      "4000000000000001\n", // quebra de linha
      "abcd000000000001", // letras
      "400000000000000a", // letra no final
      null,
      undefined,
      4000000000000001, // number
      {},
      ["4000000000000001"],
      true,
    ];

    for (const input of invalidInputs) {
      expect(isValidCardNumber(input)).toBe(false);
      const result = validateCardNumber(input);
      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.code).toBe("invalid_card_number");
        expect(result.message.length).toBeGreaterThan(0);
      }
    }
  });

  it("InvalidCardNumberError expõe name e code 'invalid_card_number'", () => {
    const err = new InvalidCardNumberError();
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("InvalidCardNumberError");
    expect(err.code).toBe("invalid_card_number");
  });
});

describe("F4 — Tabela determinística de decisão e faixas de atraso (F4-CA02, F4-CA03)", () => {
  it("mapeia 0001, 0002, 0003, 0004 e outros finais corretamente nos limites inferior, médio e superior", () => {
    const cases = [
      {
        card: "4000000000000001",
        last4: "0001",
        decision: "approved" as const,
        delayBand: "fast" as const,
        minMs: DEFAULT_GATEWAY_DELAY_CONFIG.fastMinMs,
        maxMs: DEFAULT_GATEWAY_DELAY_CONFIG.fastMaxMs,
      },
      {
        card: "4000000000000002",
        last4: "0002",
        decision: "declined" as const,
        delayBand: "fast" as const,
        minMs: DEFAULT_GATEWAY_DELAY_CONFIG.fastMinMs,
        maxMs: DEFAULT_GATEWAY_DELAY_CONFIG.fastMaxMs,
      },
      {
        card: "4000000000000003",
        last4: "0003",
        decision: "approved" as const,
        delayBand: "slow" as const,
        minMs: DEFAULT_GATEWAY_DELAY_CONFIG.slowMinMs,
        maxMs: DEFAULT_GATEWAY_DELAY_CONFIG.slowMaxMs,
      },
      {
        card: "4000000000000004",
        last4: "0004",
        decision: "declined" as const,
        delayBand: "slow" as const,
        minMs: DEFAULT_GATEWAY_DELAY_CONFIG.slowMinMs,
        maxMs: DEFAULT_GATEWAY_DELAY_CONFIG.slowMaxMs,
      },
      {
        card: "4000000000009999",
        last4: "9999",
        decision: "declined" as const,
        delayBand: "fast" as const,
        minMs: DEFAULT_GATEWAY_DELAY_CONFIG.fastMinMs,
        maxMs: DEFAULT_GATEWAY_DELAY_CONFIG.fastMaxMs,
      },
      {
        card: "5500000000000000",
        last4: "0000",
        decision: "declined" as const,
        delayBand: "fast" as const,
        minMs: DEFAULT_GATEWAY_DELAY_CONFIG.fastMinMs,
        maxMs: DEFAULT_GATEWAY_DELAY_CONFIG.fastMaxMs,
      },
      {
        card: "5500000000001234",
        last4: "1234",
        decision: "declined" as const,
        delayBand: "fast" as const,
        minMs: DEFAULT_GATEWAY_DELAY_CONFIG.fastMinMs,
        maxMs: DEFAULT_GATEWAY_DELAY_CONFIG.fastMaxMs,
      },
      {
        card: "5500000000000005",
        last4: "0005",
        decision: "declined" as const,
        delayBand: "fast" as const,
        minMs: DEFAULT_GATEWAY_DELAY_CONFIG.fastMinMs,
        maxMs: DEFAULT_GATEWAY_DELAY_CONFIG.fastMaxMs,
      },
    ];

    for (const c of cases) {
      const low = resolveCardDecisionPlan(c.card, undefined, () => 0);
      const mid = resolveCardDecisionPlan(c.card, undefined, () => 0.5);
      const high = resolveCardDecisionPlan(c.card, undefined, () => 0.999999);

      expect(low).toEqual({
        last4: c.last4,
        decision: c.decision,
        delayBand: c.delayBand,
        delayMs: c.minMs,
      });

      expect(mid.decision).toBe(c.decision);
      expect(mid.delayBand).toBe(c.delayBand);
      expect(mid.delayMs).toBeGreaterThanOrEqual(c.minMs);
      expect(mid.delayMs).toBeLessThanOrEqual(c.maxMs);

      expect(high).toEqual({
        last4: c.last4,
        decision: c.decision,
        delayBand: c.delayBand,
        delayMs: c.maxMs,
      });
    }
  });

  it("rejeita cartão inválido em resolveCardDecisionPlan com InvalidCardNumberError", () => {
    expect(() => resolveCardDecisionPlan("123")).toThrow(
      InvalidCardNumberError
    );
    expect(() =>
      resolveCardDecisionPlan("4000-0000-0000-0001")
    ).toThrow(InvalidCardNumberError);
  });

  it("valida limites inválidos em normalizeDelayConfig", () => {
    expect(() =>
      normalizeDelayConfig({ fastMinMs: 5000, fastMaxMs: 2000 })
    ).toThrow(RangeError);
    expect(() =>
      normalizeDelayConfig({ slowMinMs: -1, slowMaxMs: 1000 })
    ).toThrow(RangeError);
  });
});

describe("F4 — Configuração padrão simulada e comportamento do GatewayWorker (F4-CA02, F4-CA04)", () => {
  it("mantém modo simulado padrão sem chaves externas e faixas contidas em 2–5s e 30–40s", () => {
    expect(config.gatewayMode).toBe("simulated");
    expect(config.gatewayFastMinMs).toBeGreaterThanOrEqual(2000);
    expect(config.gatewayFastMaxMs).toBeLessThanOrEqual(5000);
    expect(config.gatewayFastMinMs).toBeLessThanOrEqual(config.gatewayFastMaxMs);

    expect(config.gatewaySlowMinMs).toBeGreaterThanOrEqual(30000);
    expect(config.gatewaySlowMaxMs).toBeLessThanOrEqual(40000);
    expect(config.gatewaySlowMinMs).toBeLessThanOrEqual(config.gatewaySlowMaxMs);

    expect(config.gatewayPollIntervalMs).toBeGreaterThan(0);
  });

  it("falha explicitamente se GATEWAY_MODE não for 'simulated'", () => {
    const dummyPool = {} as Pool;
    expect(() =>
      createSimulatedPaymentGateway(dummyPool, { gatewayMode: "stripe" })
    ).toThrow(/simulated/i);
  });

  it("GatewayWorker drena cobranças, sobrevive a erros de tick e encerra limpo no stop()", async () => {
    let calls = 0;
    const mockGateway: PaymentGateway = {
      validateCard: validateCardNumber,
      submitCharge: vi.fn(),
      getChargeByReference: vi.fn(),
      getChargeById: vi.fn(),
      registerDecisionHandler: vi.fn(),
      resolveDueCharges: vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("falha transitória simulada");
        }
        return [];
      }),
    };

    const logger = {
      error: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    };

    const worker = new GatewayWorker(mockGateway, {
      pollIntervalMs: 15,
      logger,
    });

    worker.start();
    expect(worker.isRunning()).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 60));
    await worker.stop();

    expect(worker.isRunning()).toBe(false);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
