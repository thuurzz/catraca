import { FastifyInstance } from "fastify";
import type { QueryResult, QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import * as db from "../src/db/pool";
import { cancelEvent } from "../src/services/events";
import {
  createSimulatedPaymentGateway,
  PaymentGateway,
} from "../src/services/gateway";
import {
  cancelEventTickets,
  findTicketByCodeWithEvent,
  getEventTicketStats,
  getTicketById,
  listTicketsByEventId,
  markTicketCheckedIn,
} from "../src/services/tickets";
import {
  createInMemoryCatracaDb,
  extractSessionCookie,
  isRealCatracaFullDbAvailable,
} from "./helpers/catracaTestDb";

const PARTNER_KEY = "partner-key-catraca-123";
const FUTURE_DATE =
  new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19) +
  "Z";

interface StoredPartnerKey {
  id: string;
  api_key: string;
  name: string;
  active: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createPartnerAwareInMemoryDb() {
  const base = createInMemoryCatracaDb();
  const partnerKeys = new Map<string, StoredPartnerKey>([
    [
      "pkey_default",
      {
        id: "pkey_default",
        api_key: PARTNER_KEY,
        name: "Parceiro Padrão",
        active: true,
      },
    ],
  ]);

  const query = async <T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = []
  ): Promise<QueryResult<T>> => {
    const sql = text.replace(/\s+/g, " ").trim();

    if (sql.startsWith("SELECT id, name, active FROM partner_keys WHERE api_key = $1")) {
      const apiKey = String(params[0]);
      const found = Array.from(partnerKeys.values()).find(
        (k) => k.api_key === apiKey
      );
      return {
        rows: (found
          ? [{ id: found.id, name: found.name, active: found.active }]
          : []) as unknown as T[],
        rowCount: found ? 1 : 0,
      } as QueryResult<T>;
    }

    if (sql.startsWith("INSERT INTO partner_keys")) {
      const [id, apiKey, name, active] = params as [
        string,
        string,
        string,
        boolean,
      ];
      partnerKeys.set(id, {
        id,
        api_key: apiKey,
        name,
        active: Boolean(active),
      });
      return { rows: [] as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (sql.startsWith("DELETE FROM partner_keys WHERE id = $1")) {
      const id = String(params[0]);
      const existed = partnerKeys.delete(id);
      return { rows: [] as T[], rowCount: existed ? 1 : 0 } as QueryResult<T>;
    }

    return base.query<T>(text, params);
  };

  return {
    ...base,
    query,
  };
}

describe("F8 — API de Parceiros (contrato fixo, F8-CA01..F8-CA06, CF-09, CF-10, CF-15)", () => {
  let app: FastifyInstance;
  let gateway: PaymentGateway;
  let useRealDb = false;

  const createdEventIds: string[] = [];
  const createdPartnerKeyIds: string[] = [];

  let cookieOrgA = "";
  let cookiePart = "";

  async function loginAs(email: string, password: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/login",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { email, password },
    });
    expect(res.statusCode).toBe(200);
    return extractSessionCookie(res.headers["set-cookie"]).cookiePair;
  }

  async function createEventViaOrganizer(params: {
    name: string;
    capacity: number;
    priceCents: number;
    publish?: boolean;
  }): Promise<string> {
    const createRes = await app.inject({
      method: "POST",
      url: "/organizer/events",
      headers: {
        cookie: cookieOrgA,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: params.name,
        startsAt: FUTURE_DATE,
        location: "Porão Central",
        capacity: params.capacity,
        priceCents: params.priceCents,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const eventId = createRes.json().event.id as string;
    createdEventIds.push(eventId);

    if (params.publish !== false) {
      const pubRes = await app.inject({
        method: "POST",
        url: `/organizer/events/${eventId}/publish`,
        headers: {
          cookie: cookieOrgA,
          accept: "application/json",
        },
      });
      expect(pubRes.statusCode).toBe(200);
    }

    return eventId;
  }

  async function cancelEventViaOrganizer(eventId: string): Promise<void> {
    const res = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/cancel`,
      headers: {
        cookie: cookieOrgA,
        accept: "application/json",
      },
    });
    expect(res.statusCode).toBe(200);
  }

  beforeAll(async () => {
    useRealDb = await isRealCatracaFullDbAvailable();

    let activePool = db.pool;
    if (!useRealDb) {
      const mock = createPartnerAwareInMemoryDb();
      activePool = mock.pool;
      vi.spyOn(db, "query").mockImplementation(mock.query);
      vi.spyOn(db, "withTransaction").mockImplementation(mock.withTransaction);
    }

    gateway = createSimulatedPaymentGateway(activePool, {
      delayConfig: {
        fastMinMs: 40,
        fastMaxMs: 40,
        slowMinMs: 250,
        slowMaxMs: 250,
      },
      randomFn: () => 0,
    });

    app = buildApp({
      logger: false,
      gateway,
      startGatewayWorker: false,
      registerTicketDecisionHandler: true,
    });

    cookieOrgA = await loginAs("orga@catraca.test", "senha-orga");
    cookiePart = await loginAs("part@catraca.test", "senha-part");
  });

  afterAll(async () => {
    if (useRealDb) {
      for (const keyId of createdPartnerKeyIds) {
        await db.query("DELETE FROM partner_keys WHERE id = $1", [keyId]);
      }
      for (const eventId of createdEventIds) {
        const tRes = await db.query<{ id: string }>(
          "SELECT id FROM tickets WHERE event_id = $1",
          [eventId]
        );
        const ids = tRes.rows.map((r) => r.id);
        if (ids.length > 0) {
          await db.query(
            "DELETE FROM payment_charges WHERE reference_id = ANY($1::text[])",
            [ids]
          );
        }
        await db.query("DELETE FROM tickets WHERE event_id = $1", [eventId]);
        await db.query("DELETE FROM events WHERE id = $1", [eventId]);
      }
      await db.closePool();
    } else {
      vi.restoreAllMocks();
    }
    await app.close();
  });

  describe("F8-CA01 — Autenticação obrigatória por X-Api-Key nas 3 rotas", () => {
    it("rejeita ausência de X-Api-Key, valor vazio, espaços e chave inválida com 401 {\"error\":\"unauthorized\"} nas 3 rotas", async () => {
      const routes: Array<{
        method: "GET" | "POST";
        url: string;
        payload?: Record<string, unknown>;
      }> = [
        { method: "GET", url: "/api/partner/events" },
        {
          method: "POST",
          url: "/api/partner/events/evt_qualquer/purchases",
          payload: {
            buyerEmail: "ana@example.com",
            cardNumber: "4000000000000001",
          },
        },
        { method: "GET", url: "/api/partner/tickets/tkt_qualquer" },
      ];

      const invalidHeadersList: Array<Record<string, string | string[]>> = [
        {},
        { "x-api-key": "" },
        { "x-api-key": "   " },
        { "x-api-key": "chave-errada" },
        { "x-api-key": [PARTNER_KEY, PARTNER_KEY] },
      ];

      for (const route of routes) {
        for (const extraHeaders of invalidHeadersList) {
          const res = await app.inject({
            method: route.method,
            url: route.url,
            headers: {
              ...(route.payload ? { "content-type": "application/json" } : {}),
              ...extraHeaders,
            },
            ...(route.payload ? { payload: route.payload } : {}),
          });

          expect(res.statusCode).toBe(401);
          expect(res.headers["content-type"]).toContain("application/json");
          expect(res.json()).toEqual({ error: "unauthorized" });
          expect(Object.keys(res.json())).toEqual(["error"]);
        }
      }
    });

    it("rejeita chave cadastrada em partner_keys com active = FALSE mesmo se coincidir com PARTNER_API_KEY", async () => {
      const inactiveId = `pkey_inactive_${Date.now()}`;
      const inactiveApiKey = `inactive-partner-key-${Date.now()}`;
      createdPartnerKeyIds.push(inactiveId);

      await db.query(
        `INSERT INTO partner_keys (id, api_key, name, active)
         VALUES ($1, $2, $3, $4)`,
        [inactiveId, inactiveApiKey, "Parceiro Revogado", false]
      );

      const prevEnv = process.env.PARTNER_API_KEY;
      process.env.PARTNER_API_KEY = inactiveApiKey;
      try {
        const res = await app.inject({
          method: "GET",
          url: "/api/partner/events",
          headers: { "X-Api-Key": inactiveApiKey },
        });
        expect(res.statusCode).toBe(401);
        expect(res.json()).toEqual({ error: "unauthorized" });
      } finally {
        if (prevEnv === undefined) {
          delete process.env.PARTNER_API_KEY;
        } else {
          process.env.PARTNER_API_KEY = prevEnv;
        }
      }
    });

    it("aceita override via variável de ambiente PARTNER_API_KEY quando chave não está em partner_keys", async () => {
      const customKey = `env-override-key-${Date.now()}`;
      const prevEnv = process.env.PARTNER_API_KEY;
      process.env.PARTNER_API_KEY = customKey;
      try {
        const res = await app.inject({
          method: "GET",
          url: "/api/partner/events",
          headers: { "X-Api-Key": customKey },
        });
        expect(res.statusCode).toBe(200);
        expect(Array.isArray(res.json())).toBe(true);
      } finally {
        if (prevEnv === undefined) {
          delete process.env.PARTNER_API_KEY;
        } else {
          process.env.PARTNER_API_KEY = prevEnv;
        }
      }
    });
  });

  describe("F8-CA02 & CF-09 — GET /api/partner/events (listagem exata e ciclo de vida)", () => {
    it("retorna apenas eventos publicados com exatamente as 5 chaves do contrato fixo e exclui draft e cancelled", async () => {
      const draftId = await createEventViaOrganizer({
        name: "Evento Draft F8",
        capacity: 5,
        priceCents: 5000,
        publish: false,
      });

      const publishedId = await createEventViaOrganizer({
        name: "Jazz no Porão",
        capacity: 3,
        priceCents: 10000,
        publish: true,
      });

      const cancelledId = await createEventViaOrganizer({
        name: "Evento Cancelado Listagem F8",
        capacity: 4,
        priceCents: 7000,
        publish: true,
      });
      await cancelEventViaOrganizer(cancelledId);

      const res = await app.inject({
        method: "GET",
        url: "/api/partner/events",
        headers: { "X-Api-Key": PARTNER_KEY },
      });

      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("application/json");
      const list = res.json() as Array<Record<string, unknown>>;
      expect(Array.isArray(list)).toBe(true);

      expect(list.some((ev) => ev.id === draftId)).toBe(false);
      expect(list.some((ev) => ev.id === cancelledId)).toBe(false);

      const found = list.find((ev) => ev.id === publishedId);
      expect(found).toBeDefined();
      expect(Object.keys(found!).sort()).toEqual([
        "availableSeats",
        "id",
        "name",
        "priceCents",
        "startsAt",
      ]);
      expect(typeof found!.id).toBe("string");
      expect(found!.name).toBe("Jazz no Porão");
      expect(typeof found!.startsAt).toBe("string");
      expect(found!.priceCents).toBe(10000);
      expect(found!.availableSeats).toBe(3);
    });

    it("reflete ciclo draft → published → cancelled em GET /api/partner/events e POST .../purchases", async () => {
      const eventId = await createEventViaOrganizer({
        name: "Ciclo Completo F8",
        capacity: 4,
        priceCents: 7500,
        publish: false,
      });

      // 1. Em draft: fora da listagem e 404 na compra
      const listDraft = await app.inject({
        method: "GET",
        url: "/api/partner/events",
        headers: { "X-Api-Key": PARTNER_KEY },
      });
      expect(
        (listDraft.json() as Array<{ id: string }>).some((e) => e.id === eventId)
      ).toBe(false);

      const buyDraft = await app.inject({
        method: "POST",
        url: `/api/partner/events/${eventId}/purchases`,
        headers: {
          "X-Api-Key": PARTNER_KEY,
          "content-type": "application/json",
        },
        payload: {
          buyerEmail: "ciclo@example.com",
          cardNumber: "4000000000000001",
        },
      });
      expect(buyDraft.statusCode).toBe(404);
      expect(buyDraft.json()).toEqual({ error: "event_not_available" });

      // 2. Publicar: entra na listagem com priceCents=7500 e availableSeats=4
      const pubRes = await app.inject({
        method: "POST",
        url: `/organizer/events/${eventId}/publish`,
        headers: { cookie: cookieOrgA, accept: "application/json" },
      });
      expect(pubRes.statusCode).toBe(200);

      const listPub = await app.inject({
        method: "GET",
        url: "/api/partner/events",
        headers: { "X-Api-Key": PARTNER_KEY },
      });
      const publishedItem = (
        listPub.json() as Array<{
          id: string;
          priceCents: number;
          availableSeats: number;
        }>
      ).find((e) => e.id === eventId);
      expect(publishedItem).toBeDefined();
      expect(publishedItem!.priceCents).toBe(7500);
      expect(publishedItem!.availableSeats).toBe(4);

      // 3. Cancelar: sai imediatamente da listagem e compra volta a retornar 404
      await cancelEventViaOrganizer(eventId);

      const listCanc = await app.inject({
        method: "GET",
        url: "/api/partner/events",
        headers: { "X-Api-Key": PARTNER_KEY },
      });
      expect(
        (listCanc.json() as Array<{ id: string }>).some((e) => e.id === eventId)
      ).toBe(false);

      const buyCanc = await app.inject({
        method: "POST",
        url: `/api/partner/events/${eventId}/purchases`,
        headers: {
          "X-Api-Key": PARTNER_KEY,
          "content-type": "application/json",
        },
        payload: {
          buyerEmail: "ciclo@example.com",
          cardNumber: "4000000000000001",
        },
      });
      expect(buyCanc.statusCode).toBe(404);
      expect(buyCanc.json()).toEqual({ error: "event_not_available" });
    });
  });

  describe("F8-CA03 & CF-10 — POST /api/partner/events/{eventId}/purchases (202 imediato sem vínculo a participante)", () => {
    it("retorna 202 imediato com {ticketId, code, status:'pending'}, ocupa vaga, grava participant_id=null e não vaza em /my-tickets", async () => {
      const eventId = await createEventViaOrganizer({
        name: "Compra Imediata F8",
        capacity: 3,
        priceCents: 10000,
        publish: true,
      });

      const startedAt = Date.now();
      const res = await app.inject({
        method: "POST",
        url: `/api/partner/events/${eventId}/purchases`,
        headers: {
          "X-Api-Key": PARTNER_KEY,
          "content-type": "application/json",
        },
        payload: {
          buyerEmail: "ANA@Example.com",
          cardNumber: "4000000000000003", // cartão lento (250ms no teste)
          quantity: 5, // campo extra deve ser ignorado (R06: sempre 1 ingresso)
        },
      });
      const elapsedMs = Date.now() - startedAt;

      expect(res.statusCode).toBe(202);
      expect(elapsedMs).toBeLessThan(200);
      expect(res.headers["content-type"]).toContain("application/json");

      const body = res.json() as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["code", "status", "ticketId"]);
      expect(typeof body.ticketId).toBe("string");
      expect((body.ticketId as string).length).toBeGreaterThan(0);
      expect(typeof body.code).toBe("string");
      expect((body.code as string).length).toBeGreaterThan(0);
      expect(body.status).toBe("pending");

      const ticketId = body.ticketId as string;

      // Vaga deve cair imediatamente de 3 para 2 (mesmo com quantity: 5 no payload)
      const listRes = await app.inject({
        method: "GET",
        url: "/api/partner/events",
        headers: { "X-Api-Key": PARTNER_KEY },
      });
      const ev = (
        listRes.json() as Array<{ id: string; availableSeats: number }>
      ).find((e) => e.id === eventId);
      expect(ev?.availableSeats).toBe(2);

      // Persistência no banco: participantId === null, channel === 'partner_api', buyerEmail normalizado, priceCents snapshot
      const stored = await getTicketById(ticketId);
      expect(stored).not.toBeNull();
      expect(stored!.participantId).toBeNull();
      expect(stored!.channel).toBe("partner_api");
      expect(stored!.buyerEmail).toBe("ana@example.com");
      expect(stored!.priceCents).toBe(10000);
      expect(stored!.status).toBe("pending");

      // Não aparece em "Meus ingressos" de participante
      const myTicketsRes = await app.inject({
        method: "GET",
        url: "/my-tickets",
        headers: {
          cookie: cookiePart,
          accept: "application/json",
        },
      });
      expect(myTicketsRes.statusCode).toBe(200);
      const myTickets = myTicketsRes.json().tickets as Array<{
        ticketId: string;
      }>;
      expect(myTickets.some((t) => t.ticketId === ticketId)).toBe(false);
    });
  });

  describe("F8-CA01 & F8-CA04 — Ordem EXATA dos erros (401 > 422 > 404 > 409)", () => {
    let draftEventId: string;
    let cancelledEventId: string;
    let soldOutEventId: string;
    let cancelledFullEventId: string;

    beforeAll(async () => {
      draftEventId = await createEventViaOrganizer({
        name: "Ordem Erros Draft",
        capacity: 2,
        priceCents: 2000,
        publish: false,
      });

      cancelledEventId = await createEventViaOrganizer({
        name: "Ordem Erros Cancelled",
        capacity: 2,
        priceCents: 2000,
        publish: true,
      });
      await cancelEventViaOrganizer(cancelledEventId);

      soldOutEventId = await createEventViaOrganizer({
        name: "Ordem Erros SoldOut",
        capacity: 1,
        priceCents: 2000,
        publish: true,
      });
      const fillRes = await app.inject({
        method: "POST",
        url: `/api/partner/events/${soldOutEventId}/purchases`,
        headers: {
          "X-Api-Key": PARTNER_KEY,
          "content-type": "application/json",
        },
        payload: {
          buyerEmail: "lotou@example.com",
          cardNumber: "4000000000000001",
        },
      });
      expect(fillRes.statusCode).toBe(202);

      // Evento publicado, lotado e depois cancelado (availableSeats = 0 E status = cancelled)
      cancelledFullEventId = await createEventViaOrganizer({
        name: "Ordem Erros Cancelled Full",
        capacity: 1,
        priceCents: 2000,
        publish: true,
      });
      const fillRes2 = await app.inject({
        method: "POST",
        url: `/api/partner/events/${cancelledFullEventId}/purchases`,
        headers: {
          "X-Api-Key": PARTNER_KEY,
          "content-type": "application/json",
        },
        payload: {
          buyerEmail: "lotou2@example.com",
          cardNumber: "4000000000000001",
        },
      });
      expect(fillRes2.statusCode).toBe(202);
      await cancelEventViaOrganizer(cancelledFullEventId);
    });

    it("401 vence 422 (JSON malformado e Content-Type inválido), 404 e 409", async () => {
      // 401 vs 422 (JSON quebrado + evento inexistente + sem X-Api-Key)
      const r1 = await app.inject({
        method: "POST",
        url: "/api/partner/events/evt_inexistente/purchases",
        headers: { "content-type": "application/json" },
        payload: "{json_quebrado",
      });
      expect(r1.statusCode).toBe(401);
      expect(r1.json()).toEqual({ error: "unauthorized" });

      // 401 vs 422 (Content-Type inválido + sem X-Api-Key)
      const r2 = await app.inject({
        method: "POST",
        url: "/api/partner/events/evt_inexistente/purchases",
        headers: { "content-type": "text/plain" },
        payload: "qualquer coisa",
      });
      expect(r2.statusCode).toBe(401);
      expect(r2.json()).toEqual({ error: "unauthorized" });

      // 401 vs 422/404 (chave errada + cartão inválido + e-mail inválido + evento inexistente)
      const r3 = await app.inject({
        method: "POST",
        url: "/api/partner/events/evt_inexistente/purchases",
        headers: {
          "X-Api-Key": "chave-invalida",
          "content-type": "application/json",
        },
        payload: { buyerEmail: "invalido", cardNumber: "123" },
      });
      expect(r3.statusCode).toBe(401);
      expect(r3.json()).toEqual({ error: "unauthorized" });

      // 401 vs 409 (sem X-Api-Key + corpo válido + evento lotado)
      const r4 = await app.inject({
        method: "POST",
        url: `/api/partner/events/${soldOutEventId}/purchases`,
        headers: { "content-type": "application/json" },
        payload: {
          buyerEmail: "ana@example.com",
          cardNumber: "4000000000000001",
        },
      });
      expect(r4.statusCode).toBe(401);
      expect(r4.json()).toEqual({ error: "unauthorized" });
    });

    it("422 vence 404 e 409 para JSON quebrado, corpo vazio/não-objeto, Content-Type inválido, campo faltando, e-mail inválido e cartão inválido", async () => {
      const cases: Array<{
        desc: string;
        eventId: string;
        contentType?: string;
        payload?: string | Record<string, unknown>;
      }> = [
        {
          desc: "JSON malformado em evento inexistente",
          eventId: "evt_inexistente",
          contentType: "application/json",
          payload: "{invalido",
        },
        {
          desc: "Corpo vazio com application/json em evento inexistente",
          eventId: "evt_inexistente",
          contentType: "application/json",
          payload: "",
        },
        {
          desc: "Corpo array JSON em evento inexistente",
          eventId: "evt_inexistente",
          contentType: "application/json",
          payload: "[]",
        },
        {
          desc: "Corpo null JSON em evento inexistente",
          eventId: "evt_inexistente",
          contentType: "application/json",
          payload: "null",
        },
        {
          desc: "Content-Type text/plain em evento inexistente",
          eventId: "evt_inexistente",
          contentType: "text/plain",
          payload: '{"buyerEmail":"ana@example.com","cardNumber":"4000000000000001"}',
        },
        {
          desc: "Content-Type form-urlencoded em evento inexistente",
          eventId: "evt_inexistente",
          contentType: "application/x-www-form-urlencoded",
          payload: "buyerEmail=ana@example.com&cardNumber=4000000000000001",
        },
        {
          desc: "Sem Content-Type e sem payload em evento inexistente",
          eventId: "evt_inexistente",
        },
        {
          desc: "Cartão sem 16 dígitos em evento inexistente",
          eventId: "evt_inexistente",
          contentType: "application/json",
          payload: { buyerEmail: "ana@example.com", cardNumber: "123" },
        },
        {
          desc: "Cartão com 17 dígitos em evento inexistente",
          eventId: "evt_inexistente",
          contentType: "application/json",
          payload: {
            buyerEmail: "ana@example.com",
            cardNumber: "40000000000000001",
          },
        },
        {
          desc: "Cartão com letras em evento inexistente",
          eventId: "evt_inexistente",
          contentType: "application/json",
          payload: {
            buyerEmail: "ana@example.com",
            cardNumber: "abcd000000000001",
          },
        },
        {
          desc: "E-mail mal formado em evento em rascunho",
          eventId: draftEventId,
          contentType: "application/json",
          payload: {
            buyerEmail: "sem-arroba",
            cardNumber: "4000000000000001",
          },
        },
        {
          desc: "Campo buyerEmail faltando em evento cancelado",
          eventId: cancelledEventId,
          contentType: "application/json",
          payload: { cardNumber: "4000000000000001" },
        },
        {
          desc: "Campo cardNumber faltando em evento inexistente",
          eventId: "evt_inexistente",
          contentType: "application/json",
          payload: { buyerEmail: "ana@example.com" },
        },
        {
          desc: "Cartão com hífens em evento publicado e lotado (422 vs 409)",
          eventId: soldOutEventId,
          contentType: "application/json",
          payload: {
            buyerEmail: "ana@example.com",
            cardNumber: "4000-0000-0000-0001",
          },
        },
        {
          desc: "E-mail inválido em evento publicado e lotado (422 vs 409)",
          eventId: soldOutEventId,
          contentType: "application/json",
          payload: {
            buyerEmail: "invalido@",
            cardNumber: "4000000000000001",
          },
        },
      ];

      for (const c of cases) {
        const headers: Record<string, string> = { "X-Api-Key": PARTNER_KEY };
        if (c.contentType) {
          headers["content-type"] = c.contentType;
        }
        const res = await app.inject({
          method: "POST",
          url: `/api/partner/events/${c.eventId}/purchases`,
          headers,
          ...(c.payload !== undefined ? { payload: c.payload } : {}),
        });

        expect(res.statusCode, c.desc).toBe(422);
        expect(res.json(), c.desc).toEqual({ error: "invalid_request" });
        expect(Object.keys(res.json()), c.desc).toEqual(["error"]);
      }
    });

    it("404 (event_not_available) para evento inexistente, draft e cancelled (inclusive com 0 vagas) vence 409; 409 (sold_out) para published lotado", async () => {
      const validPayload = {
        buyerEmail: "ana@example.com",
        cardNumber: "4000000000000001",
      };

      for (const unavailableEventId of [
        "evt_nao_existe_404",
        draftEventId,
        cancelledEventId,
        cancelledFullEventId,
      ]) {
        const res = await app.inject({
          method: "POST",
          url: `/api/partner/events/${unavailableEventId}/purchases`,
          headers: {
            "X-Api-Key": PARTNER_KEY,
            "content-type": "application/json",
          },
          payload: validPayload,
        });
        expect(res.statusCode).toBe(404);
        expect(res.json()).toEqual({ error: "event_not_available" });
        expect(Object.keys(res.json())).toEqual(["error"]);
      }

      const soldOutRes = await app.inject({
        method: "POST",
        url: `/api/partner/events/${soldOutEventId}/purchases`,
        headers: {
          "X-Api-Key": PARTNER_KEY,
          "content-type": "application/json",
        },
        payload: validPayload,
      });
      expect(soldOutRes.statusCode).toBe(409);
      expect(soldOutRes.json()).toEqual({ error: "sold_out" });
      expect(Object.keys(soldOutRes.json())).toEqual(["error"]);
    });
  });

  describe("F8-CA06 & CF-10 — GET /api/partner/tickets/{ticketId}, resolução do gateway e impacto mútuo vitrine ↔ API", () => {
    it("consulta ingressos da vitrine e da API com exatamente 5 chaves, reflete confirmed/declined + liberação de vaga e 404 para inexistente", async () => {
      const eventId = await createEventViaOrganizer({
        name: "Fluxo Misto F8",
        capacity: 2,
        priceCents: 10000,
        publish: true,
      });

      // 1. Compra na vitrine (F3) com cartão rápido aprovado
      const webBuy = await app.inject({
        method: "POST",
        url: `/events/${eventId}/purchase`,
        headers: {
          cookie: cookiePart,
          "content-type": "application/json",
          accept: "application/json",
        },
        payload: { cardNumber: "4000000000000001" },
      });
      expect(webBuy.statusCode).toBe(202);
      const webTicketId = webBuy.json().ticketId as string;

      // 2. Compra na API (F8) com cartão lento recusado (250ms no teste)
      const apiBuySlowDecline = await app.inject({
        method: "POST",
        url: `/api/partner/events/${eventId}/purchases`,
        headers: {
          "X-Api-Key": PARTNER_KEY,
          "content-type": "application/json",
        },
        payload: {
          buyerEmail: "t2@example.com",
          cardNumber: "4000000000000004",
        },
      });
      expect(apiBuySlowDecline.statusCode).toBe(202);
      const slowDeclineTicketId = apiBuySlowDecline.json().ticketId as string;

      // 3. Imediatamente: availableSeats === 0, API retorna 409 sold_out e vitrine exibe "Ingressos esgotados"
      const listBefore = await app.inject({
        method: "GET",
        url: "/api/partner/events",
        headers: { "X-Api-Key": PARTNER_KEY },
      });
      const evBefore = (
        listBefore.json() as Array<{ id: string; availableSeats: number }>
      ).find((e) => e.id === eventId);
      expect(evBefore?.availableSeats).toBe(0);

      const buyWhenFull = await app.inject({
        method: "POST",
        url: `/api/partner/events/${eventId}/purchases`,
        headers: {
          "X-Api-Key": PARTNER_KEY,
          "content-type": "application/json",
        },
        payload: {
          buyerEmail: "t3@example.com",
          cardNumber: "4000000000000001",
        },
      });
      expect(buyWhenFull.statusCode).toBe(409);
      expect(buyWhenFull.json()).toEqual({ error: "sold_out" });

      const showcaseHtml = await app.inject({
        method: "GET",
        url: "/",
        headers: { cookie: cookiePart },
      });
      expect(showcaseHtml.statusCode).toBe(200);
      expect(showcaseHtml.body).toContain("Ingressos esgotados");

      // 4. Após resolução do cartão lento recusado (>250ms): consulta API resolve preguiçosamente
      await sleep(290);

      const declinedTicketRes = await app.inject({
        method: "GET",
        url: `/api/partner/tickets/${slowDeclineTicketId}`,
        headers: { "X-Api-Key": PARTNER_KEY },
      });
      expect(declinedTicketRes.statusCode).toBe(200);
      const declinedBody = declinedTicketRes.json() as Record<string, unknown>;
      expect(Object.keys(declinedBody).sort()).toEqual([
        "checkedIn",
        "code",
        "eventId",
        "status",
        "ticketId",
      ]);
      expect(declinedBody.ticketId).toBe(slowDeclineTicketId);
      expect(declinedBody.eventId).toBe(eventId);
      expect(declinedBody.status).toBe("declined");
      expect(declinedBody.checkedIn).toBe(false);

      // Vaga liberada -> availableSeats === 1
      const listAfter = await app.inject({
        method: "GET",
        url: "/api/partner/events",
        headers: { "X-Api-Key": PARTNER_KEY },
      });
      const evAfter = (
        listAfter.json() as Array<{ id: string; availableSeats: number }>
      ).find((e) => e.id === eventId);
      expect(evAfter?.availableSeats).toBe(1);

      // 5. Compra a vaga liberada via API com cartão rápido aprovado e confirma ambos os canais em GET /api/partner/tickets/{id}
      const apiBuyApproved = await app.inject({
        method: "POST",
        url: `/api/partner/events/${eventId}/purchases`,
        headers: {
          "X-Api-Key": PARTNER_KEY,
          "content-type": "application/json",
        },
        payload: {
          buyerEmail: "t3@example.com",
          cardNumber: "4000000000000001",
        },
      });
      expect(apiBuyApproved.statusCode).toBe(202);
      const apiApprovedTicketId = apiBuyApproved.json().ticketId as string;

      await sleep(70);

      for (const ticketId of [webTicketId, apiApprovedTicketId]) {
        const ticketRes = await app.inject({
          method: "GET",
          url: `/api/partner/tickets/${ticketId}`,
          headers: { "X-Api-Key": PARTNER_KEY },
        });
        expect(ticketRes.statusCode).toBe(200);
        const ticketBody = ticketRes.json() as Record<string, unknown>;
        expect(Object.keys(ticketBody).sort()).toEqual([
          "checkedIn",
          "code",
          "eventId",
          "status",
          "ticketId",
        ]);
        expect(ticketBody.ticketId).toBe(ticketId);
        expect(typeof ticketBody.code).toBe("string");
        expect(ticketBody.eventId).toBe(eventId);
        expect(ticketBody.status).toBe("confirmed");
        expect(ticketBody.checkedIn).toBe(false);
      }

      // 6. Ingresso inexistente -> 404 {"error":"ticket_not_found"}
      const notFoundRes = await app.inject({
        method: "GET",
        url: "/api/partner/tickets/tkt_nao_existe_999",
        headers: { "X-Api-Key": PARTNER_KEY },
      });
      expect(notFoundRes.statusCode).toBe(404);
      expect(notFoundRes.json()).toEqual({ error: "ticket_not_found" });
      expect(Object.keys(notFoundRes.json())).toEqual(["error"]);
    });
  });

  describe("F8-CA05 — Concorrência real sob rajada (30×5 em 2 rodadas independentes)", () => {
    it("em 2 rodadas com eventos novos de lotação 5, 30 compras simultâneas resultam em exatamente 5x 202 e 25x 409 sold_out", async () => {
      for (const round of [1, 2]) {
        const eventId = await createEventViaOrganizer({
          name: `Carga F8 Rodada ${round}`,
          capacity: 5,
          priceCents: 1000,
          publish: true,
        });

        const responses = await Promise.all(
          Array.from({ length: 30 }, (_, idx) =>
            app.inject({
              method: "POST",
              url: `/api/partner/events/${eventId}/purchases`,
              headers: {
                "X-Api-Key": PARTNER_KEY,
                "content-type": "application/json",
              },
              payload: {
                buyerEmail: `carga${round}_${idx}@example.com`,
                cardNumber: "4000000000000001",
              },
            })
          )
        );

        const accepted = responses.filter((r) => r.statusCode === 202);
        const soldOut = responses.filter((r) => r.statusCode === 409);
        const others = responses.filter(
          (r) => r.statusCode !== 202 && r.statusCode !== 409
        );

        expect(others).toHaveLength(0);
        expect(accepted).toHaveLength(5);
        expect(soldOut).toHaveLength(25);

        for (const r of accepted) {
          const body = r.json() as Record<string, unknown>;
          expect(Object.keys(body).sort()).toEqual([
            "code",
            "status",
            "ticketId",
          ]);
          expect(body.status).toBe("pending");
        }
        for (const r of soldOut) {
          expect(r.json()).toEqual({ error: "sold_out" });
        }

        const tickets = await listTicketsByEventId(eventId);
        expect(tickets).toHaveLength(5);
        expect(new Set(tickets.map((t) => t.code)).size).toBe(5);
        expect(tickets.every((t) => t.participantId === null)).toBe(true);
        expect(tickets.every((t) => t.channel === "partner_api")).toBe(true);

        const listRes = await app.inject({
          method: "GET",
          url: "/api/partner/events",
          headers: { "X-Api-Key": PARTNER_KEY },
        });
        const ev = (
          listRes.json() as Array<{ id: string; availableSeats: number }>
        ).find((e) => e.id === eventId);
        expect(ev?.availableSeats).toBe(0);
      }
    });
  });

  describe("CF-15 — Equivalência operacional: ingresso comprado exclusivamente pela API participa de lotação, painel, check-in e cancelamento", () => {
    it("contabiliza em getEventTicketStats, aceita markTicketCheckedIn (checkedIn: true na API) e transiciona para refunded/cancelled em cancelEventTickets", async () => {
      const eventId = await createEventViaOrganizer({
        name: "Evento CF15 F8",
        capacity: 3,
        priceCents: 5000,
        publish: true,
      });

      // Ingresso 1: rápido aprovado -> confirmed
      const buy1 = await app.inject({
        method: "POST",
        url: `/api/partner/events/${eventId}/purchases`,
        headers: {
          "X-Api-Key": PARTNER_KEY,
          "content-type": "application/json",
        },
        payload: {
          buyerEmail: "cf15a@example.com",
          cardNumber: "4000000000000001",
        },
      });
      expect(buy1.statusCode).toBe(202);
      const tConfId = buy1.json().ticketId as string;
      const tConfCode = buy1.json().code as string;

      // Ingresso 2: lento aprovado -> permanece pending durante o teste
      const buy2 = await app.inject({
        method: "POST",
        url: `/api/partner/events/${eventId}/purchases`,
        headers: {
          "X-Api-Key": PARTNER_KEY,
          "content-type": "application/json",
        },
        payload: {
          buyerEmail: "cf15b@example.com",
          cardNumber: "4000000000000003",
        },
      });
      expect(buy2.statusCode).toBe(202);
      const tPendId = buy2.json().ticketId as string;

      await sleep(70);

      // Resolve o cartão rápido (40ms) enquanto o lento (250ms) segue pendente
      const checkConfBefore = await app.inject({
        method: "GET",
        url: `/api/partner/tickets/${tConfId}`,
        headers: { "X-Api-Key": PARTNER_KEY },
      });
      expect(checkConfBefore.statusCode).toBe(200);
      expect(checkConfBefore.json().status).toBe("confirmed");
      expect(checkConfBefore.json().checkedIn).toBe(false);

      // Vitrine (F3) reflete availableSeats === 1
      const showcaseRes = await app.inject({
        method: "GET",
        url: "/",
        headers: { accept: "application/json" },
      });
      const showcaseEvent = (
        showcaseRes.json().events as Array<{
          id: string;
          availableSeats: number;
        }>
      ).find((e) => e.id === eventId);
      expect(showcaseEvent?.availableSeats).toBe(1);

      // Painel/Estatísticas (F7) contabiliza vendas da API
      const statsBeforeCheckin = await getEventTicketStats(eventId);
      expect(statsBeforeCheckin.confirmedCount).toBe(1);
      expect(statsBeforeCheckin.pendingCount).toBe(1);
      expect(statsBeforeCheckin.checkedInCount).toBe(0);
      expect(statsBeforeCheckin.revenueCents).toBe(5000);

      // Check-in (F5) encontra por código e marca checkedIn = true
      const byCode = await findTicketByCodeWithEvent(tConfCode);
      expect(byCode).not.toBeNull();
      expect(byCode!.id).toBe(tConfId);
      const checked = await markTicketCheckedIn(tConfId, eventId);
      expect(checked).not.toBeNull();
      expect(checked!.checkedIn).toBe(true);

      const checkAfterCheckin = await app.inject({
        method: "GET",
        url: `/api/partner/tickets/${tConfId}`,
        headers: { "X-Api-Key": PARTNER_KEY },
      });
      expect(checkAfterCheckin.statusCode).toBe(200);
      expect(checkAfterCheckin.json()).toEqual({
        ticketId: tConfId,
        code: tConfCode,
        eventId,
        status: "confirmed",
        checkedIn: true,
      });

      const statsAfterCheckin = await getEventTicketStats(eventId);
      expect(statsAfterCheckin.checkedInCount).toBe(1);
      expect(statsAfterCheckin.confirmedCount).toBe(1);

      // Cancelamento (F6) transiciona confirmed -> refunded e pending -> cancelled
      await db.withTransaction(async (client) => {
        await cancelEvent(eventId, "acc_orga", client);
        const result = await cancelEventTickets(eventId, client);
        expect(result.refundedCount).toBe(1);
        expect(result.cancelledCount).toBe(1);
      });

      const confAfterCancel = await app.inject({
        method: "GET",
        url: `/api/partner/tickets/${tConfId}`,
        headers: { "X-Api-Key": PARTNER_KEY },
      });
      expect(confAfterCancel.statusCode).toBe(200);
      expect(confAfterCancel.json().status).toBe("refunded");
      expect(confAfterCancel.json().checkedIn).toBe(true);

      const pendAfterCancel = await app.inject({
        method: "GET",
        url: `/api/partner/tickets/${tPendId}`,
        headers: { "X-Api-Key": PARTNER_KEY },
      });
      expect(pendAfterCancel.statusCode).toBe(200);
      expect(pendAfterCancel.json().status).toBe("cancelled");
      expect(pendAfterCancel.json().checkedIn).toBe(false);
    });
  });
});
