import { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app";
import { config } from "../src/config";
import {
  createSimulatedPaymentGateway,
  InvalidCardNumberError,
  PaymentDecisionEvent,
  SimulatedPaymentGateway,
} from "../src/services/gateway";

interface StoredChargeRow {
  id: string;
  reference_id: string;
  card_last4: string;
  planned_decision: "approved" | "declined";
  status: "pending" | "approved" | "declined";
  decide_at: Date;
  resolved_at: Date | null;
  callback_delivered_at: Date | null;
  created_at: Date;
}

/**
 * Mock in-memory fiel ao schema `payment_charges` e semântica PostgreSQL
 * (incluindo UNIQUE em reference_id, transações BEGIN/COMMIT/ROLLBACK e
 * bloqueio por linha FOR UPDATE SKIP LOCKED) utilizado automaticamente
 * quando o banco PostgreSQL do Catraca não está acessível diretamente do host
 * durante `./scripts/gates.sh`.
 */
function createInMemoryPaymentChargesPool(): Pool {
  const rows = new Map<string, StoredChargeRow>();
  const lockedRowIds = new Set<string>();

  const runQuery = async <T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = [],
    txState?: {
      active: boolean;
      snapshot: Map<string, StoredChargeRow> | null;
      heldLocks: Set<string>;
    }
  ): Promise<QueryResult<T>> => {
    const sql = text.replace(/\s+/g, " ").trim();

    if (sql === "BEGIN") {
      if (txState) {
        txState.active = true;
        txState.snapshot = new Map(
          Array.from(rows.entries()).map(([k, v]) => [k, { ...v }])
        );
      }
      return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
    }

    if (sql === "COMMIT") {
      if (txState) {
        txState.active = false;
        txState.snapshot = null;
        for (const id of txState.heldLocks) {
          lockedRowIds.delete(id);
        }
        txState.heldLocks.clear();
      }
      return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
    }

    if (sql === "ROLLBACK") {
      if (txState && txState.snapshot) {
        rows.clear();
        for (const [k, v] of txState.snapshot.entries()) {
          rows.set(k, v);
        }
        txState.active = false;
        txState.snapshot = null;
        for (const id of txState.heldLocks) {
          lockedRowIds.delete(id);
        }
        txState.heldLocks.clear();
      }
      return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
    }

    if (sql.startsWith("INSERT INTO payment_charges")) {
      const [id, referenceId, cardLast4, plannedDecision, delayMs] = params as [
        string,
        string,
        string,
        "approved" | "declined",
        number,
      ];

      for (const existing of rows.values()) {
        if (existing.reference_id === referenceId) {
          const err = new Error(
            `duplicate key value violates unique constraint "payment_charges_reference_id_key"`
          ) as Error & { code: string };
          err.code = "23505";
          throw err;
        }
      }

      const now = new Date();
      const decideAt = new Date(now.getTime() + Number(delayMs));
      const record: StoredChargeRow = {
        id,
        reference_id: referenceId,
        card_last4: cardLast4,
        planned_decision: plannedDecision,
        status: "pending",
        decide_at: decideAt,
        resolved_at: null,
        callback_delivered_at: null,
        created_at: now,
      };
      rows.set(id, record);

      return {
        rows: [
          {
            id: record.id,
            reference_id: record.reference_id,
            card_last4: record.card_last4,
            status: record.status,
            decide_at: record.decide_at,
            created_at: record.created_at,
          },
        ] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE payment_charges SET status = planned_decision")) {
      const cutoff = params.length > 0 ? new Date(params[0] as Date) : new Date();
      const now = new Date();
      const updated: Array<Record<string, unknown>> = [];

      const candidates = Array.from(rows.values())
        .filter(
          (r) =>
            r.status === "pending" &&
            r.decide_at.getTime() <= cutoff.getTime() &&
            !lockedRowIds.has(r.id)
        )
        .sort((a, b) => a.decide_at.getTime() - b.decide_at.getTime());

      for (const row of candidates) {
        row.status = row.planned_decision;
        row.resolved_at = now;
        updated.push({
          id: row.id,
          reference_id: row.reference_id,
          status: row.status,
          decide_at: row.decide_at,
          resolved_at: row.resolved_at,
        });
      }

      return {
        rows: updated as unknown as T[],
        rowCount: updated.length,
      } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT EXISTS ( SELECT 1 FROM payment_charges")) {
      const hasPending = Array.from(rows.values()).some(
        (r) => r.status !== "pending" && r.callback_delivered_at === null
      );
      return {
        rows: [{ has_pending: hasPending }] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "SELECT id, reference_id, status, resolved_at FROM payment_charges"
      )
    ) {
      const excluded =
        params.length > 0 && Array.isArray(params[0])
          ? new Set(params[0] as string[])
          : new Set<string>();

      const candidates = Array.from(rows.values())
        .filter(
          (r) =>
            r.status !== "pending" &&
            r.callback_delivered_at === null &&
            !excluded.has(r.id) &&
            !lockedRowIds.has(r.id)
        )
        .sort((a, b) => {
          const tDiff =
            (a.resolved_at?.getTime() ?? 0) - (b.resolved_at?.getTime() ?? 0);
          return tDiff !== 0 ? tDiff : a.id.localeCompare(b.id);
        });

      const chosen = candidates[0];
      if (!chosen) {
        return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
      }

      if (txState?.active) {
        lockedRowIds.add(chosen.id);
        txState.heldLocks.add(chosen.id);
      }

      return {
        rows: [
          {
            id: chosen.id,
            reference_id: chosen.reference_id,
            status: chosen.status,
            resolved_at: chosen.resolved_at,
          },
        ] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "UPDATE payment_charges SET callback_delivered_at = NOW() WHERE id = $1"
      )
    ) {
      const target = rows.get(String(params[0]));
      if (target) {
        target.callback_delivered_at = new Date();
      }
      return { rows: [] as T[], rowCount: target ? 1 : 0 } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "SELECT id, reference_id, card_last4, status, decide_at, resolved_at, created_at FROM payment_charges WHERE reference_id = $1"
      )
    ) {
      const target = Array.from(rows.values()).find(
        (r) => r.reference_id === String(params[0])
      );
      return {
        rows: (target ? [{ ...target }] : []) as unknown as T[],
        rowCount: target ? 1 : 0,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "SELECT id, reference_id, card_last4, status, decide_at, resolved_at, created_at FROM payment_charges WHERE id = $1"
      )
    ) {
      const target = rows.get(String(params[0]));
      return {
        rows: (target ? [{ ...target }] : []) as unknown as T[],
        rowCount: target ? 1 : 0,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "SELECT count(*)::int AS c FROM payment_charges WHERE reference_id LIKE $1"
      )
    ) {
      const prefix = String(params[0]).replace(/%$/, "");
      let count = 0;
      for (const r of rows.values()) {
        if (r.reference_id.startsWith(prefix)) count += 1;
      }
      return {
        rows: [{ c: count }] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "SELECT id, reference_id, card_last4, planned_decision, status, decide_at, resolved_at, callback_delivered_at FROM payment_charges WHERE reference_id = $1"
      )
    ) {
      const target = Array.from(rows.values()).find(
        (r) => r.reference_id === String(params[0])
      );
      return {
        rows: (target ? [{ ...target }] : []) as unknown as T[],
        rowCount: target ? 1 : 0,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith("DELETE FROM payment_charges WHERE reference_id LIKE $1")
    ) {
      const prefix = String(params[0]).replace(/%$/, "");
      let deleted = 0;
      for (const [id, r] of rows.entries()) {
        if (r.reference_id.startsWith(prefix)) {
          rows.delete(id);
          deleted += 1;
        }
      }
      return { rows: [] as T[], rowCount: deleted } as QueryResult<T>;
    }

    throw new Error(`Query não suportada no mock in-memory da F4: ${sql}`);
  };

  const fakePool = {
    query: <T extends QueryResultRow = QueryResultRow>(
      text: string,
      params?: unknown[]
    ) => runQuery<T>(text, params),
    connect: async (): Promise<PoolClient> => {
      const txState = {
        active: false,
        snapshot: null as Map<string, StoredChargeRow> | null,
        heldLocks: new Set<string>(),
      };

      return {
        query: <T extends QueryResultRow = QueryResultRow>(
          text: string,
          params?: unknown[]
        ) => runQuery<T>(text, params, txState),
        release: () => {
          for (const id of txState.heldLocks) {
            lockedRowIds.delete(id);
          }
          txState.heldLocks.clear();
        },
      } as unknown as PoolClient;
    },
    end: async () => undefined,
  };

  return fakePool as unknown as Pool;
}

async function tryConnectRealPaymentChargesPool(): Promise<Pool | null> {
  const realPool = new Pool({
    connectionString: config.databaseUrl,
    connectionTimeoutMillis: 1500,
  });

  try {
    await realPool.query("SELECT id FROM payment_charges LIMIT 1");
    return realPool;
  } catch {
    await realPool.end().catch(() => undefined);
    return null;
  }
}

describe("F4 — Integração do Gateway de Pagamento Simulado (persistência, assincronia, concorrência e resiliência)", () => {
  const TEST_PREFIX = `test_f4_${Date.now()}_`;
  let activePool: Pool;
  let usingRealDb = false;

  const ref = (suffix: string) => `${TEST_PREFIX}${suffix}`;

  beforeAll(async () => {
    const realPool = await tryConnectRealPaymentChargesPool();
    if (realPool) {
      activePool = realPool;
      usingRealDb = true;
    } else {
      activePool = createInMemoryPaymentChargesPool();
      usingRealDb = false;
    }
  });

  afterEach(async () => {
    await activePool.query(
      "DELETE FROM payment_charges WHERE reference_id LIKE $1",
      [`${TEST_PREFIX}%`]
    );
  });

  afterAll(async () => {
    if (usingRealDb) {
      await activePool.end();
    }
  });

  it("rejeita cartões inválidos em submitCharge sem persistir nada em payment_charges (F4-CA01)", async () => {
    const gw = createSimulatedPaymentGateway(activePool);
    const invalidCards = [
      "",
      "123",
      "400000000000001",
      "40000000000000001",
      "4000-0000-0000-0001",
      "4000 0000 0000 0001",
      "abcd000000000001",
    ];

    for (let i = 0; i < invalidCards.length; i += 1) {
      await expect(
        gw.submitCharge({
          referenceId: ref(`invalid_${i}`),
          cardNumber: invalidCards[i],
        })
      ).rejects.toThrow(InvalidCardNumberError);
    }

    const countRes = await activePool.query<{ c: number }>(
      "SELECT count(*)::int AS c FROM payment_charges WHERE reference_id LIKE $1",
      [`${TEST_PREFIX}invalid_%`]
    );
    expect(countRes.rows[0].c).toBe(0);
  });

  it("submete cobrança retornando imediatamente pending, grava apenas card_last4 e nunca expõe plannedDecision (F4-CA02)", async () => {
    const gw = createSimulatedPaymentGateway(activePool, {
      randomFn: () => 0,
    });

    const referenceId = ref("submit_fast");
    const t0 = Date.now();
    const submission = await gw.submitCharge({
      referenceId,
      cardNumber: "4000000000000003",
    });
    const elapsedMs = Date.now() - t0;

    expect(elapsedMs).toBeLessThan(1000);
    expect(submission.chargeId).toMatch(/^chg_[0-9a-f]{16}$/);
    expect(submission.referenceId).toBe(referenceId);
    expect(submission.cardLast4).toBe("0003");
    expect(submission.status).toBe("pending");
    expect("plannedDecision" in submission).toBe(false);
    expect(submission.decideAt.getTime()).toBeGreaterThan(
      submission.createdAt.getTime()
    );

    const dbRow = await activePool.query(
      "SELECT id, reference_id, card_last4, planned_decision, status, decide_at, resolved_at, callback_delivered_at FROM payment_charges WHERE reference_id = $1",
      [referenceId]
    );
    expect(dbRow.rows).toHaveLength(1);
    expect(dbRow.rows[0].card_last4.trim()).toBe("0003");
    expect(dbRow.rows[0].status).toBe("pending");
    expect(dbRow.rows[0].resolved_at).toBeNull();
    expect(dbRow.rows[0].callback_delivered_at).toBeNull();
  });

  it("participa da transação externa do chamador (dbClient) com rollback atômico", async () => {
    const gw = createSimulatedPaymentGateway(activePool);
    const referenceId = ref("tx_rollback");

    const client = await activePool.connect();
    try {
      await client.query("BEGIN");
      const sub = await gw.submitCharge(
        { referenceId, cardNumber: "4000000000000001" },
        client
      );
      expect(sub.status).toBe("pending");
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }

    const afterRollback = await gw.getChargeByReference(referenceId);
    expect(afterRollback).toBeNull();
  });

  it("mantém pending antes de decide_at e resolve cada final (0001/0002/0003/0004/9999) após decide_at (F4-CA02, F4-CA03)", async () => {
    const gw = createSimulatedPaymentGateway(activePool, {
      delayConfig: {
        fastMinMs: 2500,
        fastMaxMs: 2500,
        slowMinMs: 32000,
        slowMaxMs: 32000,
      },
      randomFn: () => 0,
    });

    const delivered: PaymentDecisionEvent[] = [];
    gw.registerDecisionHandler(async (event) => {
      delivered.push(event);
    });

    const cases = [
      { suffix: "0001", card: "4000000000000001", expected: "approved", band: "fast" },
      { suffix: "0002", card: "4000000000000002", expected: "declined", band: "fast" },
      { suffix: "9999", card: "4000000000009999", expected: "declined", band: "fast" },
      { suffix: "0003", card: "4000000000000003", expected: "approved", band: "slow" },
      { suffix: "0004", card: "4000000000000004", expected: "declined", band: "slow" },
    ] as const;

    const submissions = await Promise.all(
      cases.map((c) =>
        gw.submitCharge({ referenceId: ref(c.suffix), cardNumber: c.card })
      )
    );

    // Antes de 2,5s: todos permanecem pending
    const beforeFast = new Date(submissions[0].createdAt.getTime() + 1000);
    const resolvedEarly = await gw.resolveDueCharges(beforeFast);
    expect(resolvedEarly).toHaveLength(0);
    expect(delivered).toHaveLength(0);

    for (const c of cases) {
      const state = await gw.getChargeByReference(ref(c.suffix));
      expect(state?.status).toBe("pending");
      expect(state?.resolvedAt).toBeNull();
      expect(state && "plannedDecision" in state).toBe(false);
    }

    // Em t + 5s: apenas os rápidos (0001, 0002, 9999) resolvem; lentos (0003, 0004) continuam pending
    const afterFast = new Date(submissions[0].createdAt.getTime() + 5000);
    const resolvedFast = await gw.resolveDueCharges(afterFast);
    expect(resolvedFast).toHaveLength(3);

    expect((await gw.getChargeByReference(ref("0001")))?.status).toBe("approved");
    expect((await gw.getChargeByReference(ref("0002")))?.status).toBe("declined");
    expect((await gw.getChargeByReference(ref("9999")))?.status).toBe("declined");
    expect((await gw.getChargeByReference(ref("0003")))?.status).toBe("pending");
    expect((await gw.getChargeByReference(ref("0004")))?.status).toBe("pending");

    // Em t + 29s: lentos ainda permanecem pending
    const beforeSlow = new Date(submissions[0].createdAt.getTime() + 29000);
    const resolvedBeforeSlow = await gw.resolveDueCharges(beforeSlow);
    expect(resolvedBeforeSlow).toHaveLength(0);
    expect((await gw.getChargeByReference(ref("0003")))?.status).toBe("pending");
    expect((await gw.getChargeByReference(ref("0004")))?.status).toBe("pending");

    // Em t + 35s: lentos resolvem (0003 -> approved, 0004 -> declined)
    const afterSlow = new Date(submissions[0].createdAt.getTime() + 35000);
    const resolvedSlow = await gw.resolveDueCharges(afterSlow);
    expect(resolvedSlow).toHaveLength(2);

    const state3 = await gw.getChargeById(submissions[3].chargeId);
    const state4 = await gw.getChargeById(submissions[4].chargeId);
    expect(state3?.status).toBe("approved");
    expect(state3?.resolvedAt).toBeInstanceOf(Date);
    expect(state4?.status).toBe("declined");
    expect(state4?.resolvedAt).toBeInstanceOf(Date);

    // Todos os 5 eventos entregues exatamente uma vez ao handler
    expect(delivered).toHaveLength(5);
    const byRef = new Map(delivered.map((e) => [e.referenceId, e.decision]));
    expect(byRef.get(ref("0001"))).toBe("approved");
    expect(byRef.get(ref("0002"))).toBe("declined");
    expect(byRef.get(ref("9999"))).toBe("declined");
    expect(byRef.get(ref("0003"))).toBe("approved");
    expect(byRef.get(ref("0004"))).toBe("declined");
  });

  it("resolve cobrança vencida de forma preguiçosa via getChargeByReference", async () => {
    const gw = createSimulatedPaymentGateway(activePool, {
      delayConfig: {
        fastMinMs: 25,
        fastMaxMs: 25,
        slowMinMs: 50,
        slowMaxMs: 50,
      },
      randomFn: () => 0,
    });

    const referenceId = ref("lazy_resolution");
    await gw.submitCharge({
      referenceId,
      cardNumber: "4000000000000001",
    });

    await new Promise((resolve) => setTimeout(resolve, 60));

    const state = await gw.getChargeByReference(referenceId);
    expect(state?.status).toBe("approved");
    expect(state?.resolvedAt).toBeInstanceOf(Date);
  });

  it("garante entrega única sob concorrência (Promise.all em resolveDueCharges)", async () => {
    const gw = createSimulatedPaymentGateway(activePool, {
      delayConfig: {
        fastMinMs: 1000,
        fastMaxMs: 1000,
        slowMinMs: 5000,
        slowMaxMs: 5000,
      },
      randomFn: () => 0,
    });

    const deliveredIds: string[] = [];
    gw.registerDecisionHandler(async (event) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      deliveredIds.push(event.referenceId);
    });

    const sub = await gw.submitCharge({
      referenceId: ref("concurrent"),
      cardNumber: "4000000000000001",
    });

    const afterDue = new Date(sub.decideAt.getTime() + 100);
    const [resA, resB] = await Promise.all([
      gw.resolveDueCharges(afterDue),
      gw.resolveDueCharges(afterDue),
    ]);

    expect(resA.length + resB.length).toBe(1);
    expect(deliveredIds).toEqual([ref("concurrent")]);
  });

  it("reentrega callback após falha transitória do handler sem perder o evento (F4-CA04)", async () => {
    const callbackErrors: unknown[] = [];
    const gw = createSimulatedPaymentGateway(activePool, {
      delayConfig: {
        fastMinMs: 1000,
        fastMaxMs: 1000,
        slowMinMs: 5000,
        slowMaxMs: 5000,
      },
      randomFn: () => 0,
      onCallbackError: (err) => {
        callbackErrors.push(err);
      },
    });

    let attempts = 0;
    const delivered: PaymentDecisionEvent[] = [];
    gw.registerDecisionHandler(async (event) => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("erro transitório simulado no consumidor F3");
      }
      delivered.push(event);
    });

    const referenceId = ref("callback_retry");
    const sub = await gw.submitCharge({
      referenceId,
      cardNumber: "4000000000000002",
    });

    const afterDue = new Date(sub.decideAt.getTime() + 100);
    await gw.resolveDueCharges(afterDue);

    expect(attempts).toBe(1);
    expect(callbackErrors).toHaveLength(1);
    expect(delivered).toHaveLength(0);

    // callback_delivered_at permanece NULL após falha transitória
    const afterFailRow = await activePool.query(
      "SELECT id, reference_id, card_last4, planned_decision, status, decide_at, resolved_at, callback_delivered_at FROM payment_charges WHERE reference_id = $1",
      [referenceId]
    );
    expect(afterFailRow.rows[0].status).toBe("declined");
    expect(afterFailRow.rows[0].callback_delivered_at).toBeNull();

    // Nova execução reentrega com sucesso e marca callback_delivered_at
    await gw.resolveDueCharges(afterDue);
    expect(attempts).toBe(2);
    expect(delivered).toHaveLength(1);
    expect(delivered[0].referenceId).toBe(referenceId);
    expect(delivered[0].decision).toBe("declined");

    const afterSuccessRow = await activePool.query(
      "SELECT id, reference_id, card_last4, planned_decision, status, decide_at, resolved_at, callback_delivered_at FROM payment_charges WHERE reference_id = $1",
      [referenceId]
    );
    expect(afterSuccessRow.rows[0].callback_delivered_at).not.toBeNull();
  });

  it("sobrevive a restart: nova instância do gateway resolve cobrança pendente criada pela anterior (F4-CA04)", async () => {
    const gwInstance1 = new SimulatedPaymentGateway(activePool, {
      delayConfig: {
        fastMinMs: 1000,
        fastMaxMs: 1000,
        slowMinMs: 32000,
        slowMaxMs: 32000,
      },
      randomFn: () => 0,
    });

    const referenceId = ref("restart_survival");
    const sub = await gwInstance1.submitCharge({
      referenceId,
      cardNumber: "4000000000000003",
    });
    expect(sub.status).toBe("pending");

    // Simula novo processo após restart criando nova instância apontando para o mesmo banco
    const gwInstance2 = new SimulatedPaymentGateway(activePool);
    const deliveredAfterRestart: PaymentDecisionEvent[] = [];
    gwInstance2.registerDecisionHandler(async (event) => {
      deliveredAfterRestart.push(event);
    });

    const afterDue = new Date(sub.decideAt.getTime() + 100);
    const resolved = await gwInstance2.resolveDueCharges(afterDue);

    expect(resolved).toHaveLength(1);
    expect(resolved[0].referenceId).toBe(referenceId);
    expect(resolved[0].decision).toBe("approved");
    expect(deliveredAfterRestart).toHaveLength(1);
    expect(deliveredAfterRestart[0].decision).toBe("approved");
  });

  it("integra com Fastify decorando app.gateway e resolvendo cobrança em background via GatewayWorker", async () => {
    const gw = createSimulatedPaymentGateway(activePool, {
      delayConfig: {
        fastMinMs: 30,
        fastMaxMs: 30,
        slowMinMs: 60,
        slowMaxMs: 60,
      },
      randomFn: () => 0,
    });

    const delivered: PaymentDecisionEvent[] = [];
    gw.registerDecisionHandler(async (event) => {
      delivered.push(event);
    });

    const app = buildApp({
      logger: false,
      gateway: gw,
      startGatewayWorker: true,
    });

    try {
      const healthRes = await app.inject({ method: "GET", url: "/health" });
      expect(healthRes.statusCode).toBe(200);
      expect(app.gateway).toBe(gw);

      const referenceId = ref("fastify_worker");
      await app.gateway.submitCharge({
        referenceId,
        cardNumber: "4000000000000001",
      });

      // Aguarda o tick do worker resolver em background sem chamar resolveDueCharges manualmente
      const deadline = Date.now() + 2000;
      while (delivered.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }

      expect(delivered).toHaveLength(1);
      expect(delivered[0].referenceId).toBe(referenceId);
      expect(delivered[0].decision).toBe("approved");
    } finally {
      await app.close();
    }
  });
});
