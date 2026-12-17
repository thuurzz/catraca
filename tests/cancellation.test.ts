import { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import * as db from "../src/db/pool";
import { cancelPublishedEvent } from "../src/services/cancellation";
import {
  EventDomainError,
  EventRecord,
  getEventById,
  listPublishedEvents,
} from "../src/services/events";
import {
  createSimulatedPaymentGateway,
  PaymentGateway,
} from "../src/services/gateway";
import {
  applyGatewayDecision,
  findTicketByCodeWithEvent,
  getEventSeatAvailability,
  getEventTicketStats,
  getTicketById,
  listTicketsByEventId,
  markTicketCheckedIn,
  PurchaseDomainError,
  purchaseTicket,
} from "../src/services/tickets";
import {
  createInMemoryCatracaDb,
  extractSessionCookie,
  isRealCatracaFullDbAvailable,
} from "./helpers/catracaTestDb";

const FUTURE_DATE =
  new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19) +
  "Z";
const FUTURE_DATE_2 =
  new Date(Date.now() + 45 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19) +
  "Z";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("F6 — Cancelamento irreversível de eventos (F6-CA01..F6-CA04, CF-05, CF-06, CF-13, CF-14)", () => {
  let app: FastifyInstance;
  let gateway: PaymentGateway;
  let useRealDb = false;
  let inMemoryDb: ReturnType<typeof createInMemoryCatracaDb> | null = null;

  const createdEventIds: string[] = [];

  let cookieOrgA = "";
  let cookieOrgB = "";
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

  async function createEventViaApi(params: {
    name: string;
    capacity: number;
    priceCents: number;
    publish?: boolean;
    cookie?: string;
  }): Promise<string> {
    const orgCookie = params.cookie ?? cookieOrgA;
    const createRes = await app.inject({
      method: "POST",
      url: "/organizer/events",
      headers: {
        cookie: orgCookie,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: params.name,
        startsAt: FUTURE_DATE,
        location: "Bar Central",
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
          cookie: orgCookie,
          accept: "application/json",
        },
      });
      expect(pubRes.statusCode).toBe(200);
    }

    return eventId;
  }

  async function buyWebTicket(
    eventId: string,
    cardNumber: string
  ): Promise<{ ticketId: string; code: string }> {
    const res = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber },
    });
    expect(res.statusCode).toBe(202);
    const body = res.json();
    return { ticketId: body.ticketId as string, code: body.code as string };
  }

  async function getChargeDeliveryState(referenceId: string): Promise<{
    status: string;
    callbackDelivered: boolean;
  }> {
    if (useRealDb) {
      const res = await db.query<{
        status: string;
        callback_delivered_at: Date | string | null;
      }>(
        `SELECT status, callback_delivered_at
           FROM payment_charges
          WHERE reference_id = $1`,
        [referenceId]
      );
      expect(res.rows).toHaveLength(1);
      return {
        status: res.rows[0].status,
        callbackDelivered: res.rows[0].callback_delivered_at !== null,
      };
    }

    const row = Array.from(inMemoryDb!.tables.charges.values()).find(
      (c) => c.reference_id === referenceId
    );
    expect(row).toBeDefined();
    return {
      status: row!.status,
      callbackDelivered: row!.callback_delivered_at !== null,
    };
  }

  beforeAll(async () => {
    useRealDb = await isRealCatracaFullDbAvailable();

    let activePool = db.pool;
    if (!useRealDb) {
      inMemoryDb = createInMemoryCatracaDb();
      activePool = inMemoryDb.pool;
      vi.spyOn(db, "query").mockImplementation(inMemoryDb.query);
      vi.spyOn(db, "withTransaction").mockImplementation(
        inMemoryDb.withTransaction
      );
    }

    gateway = createSimulatedPaymentGateway(activePool, {
      delayConfig: {
        fastMinMs: 25,
        fastMaxMs: 25,
        slowMinMs: 35_000,
        slowMaxMs: 35_000,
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
    cookieOrgB = await loginAs("orgb@catraca.test", "senha-orgb");
    cookiePart = await loginAs("part@catraca.test", "senha-part");
  });

  afterAll(async () => {
    if (useRealDb) {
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

  it("Caso 1 (F6-CA01, CF-05): cancelamento irreversível pela gestão (HTML 303 e JSON 200) e bloqueio de draft, duplo cancelamento, edição e republicação", async () => {
    const eventId = await createEventViaApi({
      name: "Show Cancelamento Irreversível",
      capacity: 5,
      priceCents: 5000,
      publish: false,
    });

    // Evento em draft não exibe botão de cancelamento e rejeita POST /cancel com 409 invalid_status_transition
    const draftPage = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: { cookie: cookieOrgA },
    });
    expect(draftPage.statusCode).toBe(200);
    expect(draftPage.body).not.toContain(`/organizer/events/${eventId}/cancel`);

    const cancelDraftRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/cancel`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(cancelDraftRes.statusCode).toBe(409);
    expect(cancelDraftRes.json().error).toBe("invalid_status_transition");

    // Publicar e confirmar formulário de cancelamento na página de gestão
    const publishRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/publish`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(publishRes.statusCode).toBe(200);

    const publishedPage = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: { cookie: cookieOrgA },
    });
    expect(publishedPage.statusCode).toBe(200);
    expect(publishedPage.body).toContain(
      `action="/organizer/events/${eventId}/cancel"`
    );
    expect(publishedPage.body).toContain("Cancelar evento");

    // Cancelar pelo fluxo HTML -> 303 See Other para página de gestão
    const cancelHtmlRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/cancel`,
      headers: { cookie: cookieOrgA },
    });
    expect(cancelHtmlRes.statusCode).toBe(303);
    expect(cancelHtmlRes.headers.location).toBe(`/organizer/events/${eventId}`);

    // Conferir página de gestão pós-cancelamento: badge Cancelado, sem forms de edição/publicação/cancelamento
    const cancelledPage = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: { cookie: cookieOrgA },
    });
    expect(cancelledPage.statusCode).toBe(200);
    expect(cancelledPage.body).toContain("Cancelado");
    expect(cancelledPage.body).toContain("Vagas ocupadas:</strong> 0");
    expect(cancelledPage.body).toContain("Vagas disponíveis:</strong> 0");
    expect(cancelledPage.body).not.toContain(`/organizer/events/${eventId}/edit`);
    expect(cancelledPage.body).not.toContain(
      `/organizer/events/${eventId}/publish`
    );
    expect(cancelledPage.body).not.toContain(
      `/organizer/events/${eventId}/cancel`
    );

    // Duplo cancelamento -> 409 event_cancelled
    const doubleCancelRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/cancel`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(doubleCancelRes.statusCode).toBe(409);
    expect(doubleCancelRes.json().error).toBe("event_cancelled");

    // Edição direta via PATCH -> 409 event_cancelled
    const patchRes = await app.inject({
      method: "PATCH",
      url: `/organizer/events/${eventId}`,
      headers: {
        cookie: cookieOrgA,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Tentativa Editada",
        startsAt: FUTURE_DATE_2,
        location: "Outro Local",
        capacity: 10,
        priceCents: 9900,
      },
    });
    expect(patchRes.statusCode).toBe(409);
    expect(patchRes.json().error).toBe("event_cancelled");

    // Edição direta via POST /edit (HTML form) -> 409
    const postEditRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/edit`,
      headers: {
        cookie: cookieOrgA,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        name: "Tentativa Editada",
        startsAt: "2027-06-01T21:00",
        location: "Outro Local",
        capacity: "10",
        price: "99,00",
      }).toString(),
    });
    expect(postEditRes.statusCode).toBe(409);

    // Republicação direta via POST /publish -> 409 event_cancelled
    const republishRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/publish`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(republishRes.statusCode).toBe(409);
    expect(republishRes.json().error).toBe("event_cancelled");

    // Dados permanecem inalterados no banco
    const persisted = await getEventById(eventId);
    expect(persisted?.status).toBe("cancelled");
    expect(persisted?.name).toBe("Show Cancelamento Irreversível");
    expect(persisted?.capacity).toBe(5);
    expect(persisted?.priceCents).toBe(5000);
    expect(persisted?.occupiedSeats).toBe(0);
    expect(persisted?.availableSeats).toBe(0);

    // Fluxo JSON 200 retorna event + cancelledTickets + refundedTickets
    const jsonEventId = await createEventViaApi({
      name: "Show Cancelamento JSON",
      capacity: 4,
      priceCents: 6000,
    });
    const cancelJsonRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${jsonEventId}/cancel`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(cancelJsonRes.statusCode).toBe(200);
    const cancelJson = cancelJsonRes.json();
    expect(cancelJson.event.id).toBe(jsonEventId);
    expect(cancelJson.event.status).toBe("cancelled");
    expect(cancelJson.event.occupiedSeats).toBe(0);
    expect(cancelJson.event.availableSeats).toBe(0);
    expect(cancelJson.cancelledTickets).toBe(0);
    expect(cancelJson.refundedTickets).toBe(0);
  });

  it("Caso 2 (R13): isolamento de acesso no cancelamento (visitante 401, participante 403, organizador B 403, inexistente 404)", async () => {
    const eventId = await createEventViaApi({
      name: "Evento Privado Org A",
      capacity: 3,
      priceCents: 4000,
    });
    const ticket = await buyWebTicket(eventId, "4000000000000003");

    // Visitante (sem cookie) -> 401
    const visitorRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/cancel`,
      headers: { accept: "application/json" },
    });
    expect(visitorRes.statusCode).toBe(401);
    expect(visitorRes.body).not.toContain("Evento Privado Org A");

    // Participante -> 403
    const partRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/cancel`,
      headers: { cookie: cookiePart, accept: "application/json" },
    });
    expect(partRes.statusCode).toBe(403);
    expect(partRes.body).not.toContain("Evento Privado Org A");

    // Organizador B (não dono) -> 403
    const orgBRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/cancel`,
      headers: { cookie: cookieOrgB, accept: "application/json" },
    });
    expect(orgBRes.statusCode).toBe(403);
    expect(orgBRes.json().error).toBe("forbidden");
    expect(orgBRes.body).not.toContain("Evento Privado Org A");

    // Evento inexistente -> 404
    const notFoundRes = await app.inject({
      method: "POST",
      url: "/organizer/events/evt_inexistente_f6/cancel",
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(notFoundRes.statusCode).toBe(404);
    expect(notFoundRes.json().error).toBe("not_found");

    // Evento permanece published e ingresso permanece pending
    const persistedEvent = await getEventById(eventId);
    expect(persistedEvent?.status).toBe("published");
    expect(persistedEvent?.occupiedSeats).toBe(1);
    const persistedTicket = await getTicketById(ticket.ticketId);
    expect(persistedTicket?.status).toBe("pending");
  });

  it("Caso 3 (F6-CA02, CF-05): saída imediata da vitrine/listagem e recusa de novas compras (404 event_not_available) na vitrine e API", async () => {
    const eventId = await createEventViaApi({
      name: "Jazz Saída Vitrine F6",
      capacity: 5,
      priceCents: 5000,
    });

    // Antes do cancelamento: visível em GET / (JSON e HTML) e em listPublishedEvents()
    const beforeJson = await app.inject({
      method: "GET",
      url: "/",
      headers: { accept: "application/json" },
    });
    expect(
      beforeJson.json().events.some((e: EventRecord) => e.id === eventId)
    ).toBe(true);
    expect((await listPublishedEvents()).some((e) => e.id === eventId)).toBe(
      true
    );

    // Cancelar evento
    const cancelRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/cancel`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().event.status).toBe("cancelled");

    // Imediatamente fora da vitrine JSON, vitrine HTML e listPublishedEvents()
    const afterJson = await app.inject({
      method: "GET",
      url: "/",
      headers: { accept: "application/json" },
    });
    expect(
      afterJson.json().events.some((e: EventRecord) => e.id === eventId)
    ).toBe(false);

    const afterHtml = await app.inject({ method: "GET", url: "/" });
    expect(afterHtml.statusCode).toBe(200);
    expect(afterHtml.body).not.toContain("Jazz Saída Vitrine F6");

    expect((await listPublishedEvents()).some((e) => e.id === eventId)).toBe(
      false
    );

    // Tentativa de compra pela vitrine (JSON e HTML) -> 404 event_not_available
    const webPurchaseJson = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000001" },
    });
    expect(webPurchaseJson.statusCode).toBe(404);
    expect(webPurchaseJson.json().error).toBe("event_not_available");

    const webPurchaseHtml = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        cardNumber: "4000000000000001",
      }).toString(),
    });
    expect(webPurchaseHtml.statusCode).toBe(404);

    // Tentativa de compra pelo serviço do canal partner_api -> PurchaseDomainError 404 event_not_available
    await expect(
      purchaseTicket(
        {
          channel: "partner_api",
          eventId,
          buyerEmail: "parceiro@example.com",
          cardNumber: "4000000000000001",
        },
        gateway
      )
    ).rejects.toMatchObject({
      name: "PurchaseDomainError",
      code: "event_not_available",
      statusCode: 404,
    });

    expect(await listTicketsByEventId(eventId)).toHaveLength(0);
  });

  it("Caso 4 (F6-CA03, CF-06): transição em lote (< 10s) para web e partner_api (confirmed->refunded, pending->cancelled, declined preservado) e vagas = 0", async () => {
    const eventId = await createEventViaApi({
      name: "Festival Multi-Canal F6",
      capacity: 6,
      priceCents: 5000,
    });

    // 1. Criar 2 confirmados (web + partner_api) e 1 recusado (web)
    const webConf = await buyWebTicket(eventId, "4000000000000001");
    const webDecl = await buyWebTicket(eventId, "4000000000000002");
    const apiConf = await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "conf@partner.test",
        cardNumber: "4000000000000001",
      },
      gateway
    );

    // Resolver cartões rápidos (25ms)
    await sleep(50);
    await gateway.resolveDueCharges();

    // 2. Criar 2 pendentes lentos (web 0003 + partner_api 0004)
    const webPend = await buyWebTicket(eventId, "4000000000000003");
    const apiPend = await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "pend@partner.test",
        cardNumber: "4000000000000004",
      },
      gateway
    );

    // Confirmar pré-condição: 2 confirmed, 2 pending, 1 declined; occupied_seats = 4
    expect((await getTicketById(webConf.ticketId))?.status).toBe("confirmed");
    expect((await getTicketById(apiConf.ticket.id))?.status).toBe("confirmed");
    expect((await getTicketById(webPend.ticketId))?.status).toBe("pending");
    expect((await getTicketById(apiPend.ticket.id))?.status).toBe("pending");
    expect((await getTicketById(webDecl.ticketId))?.status).toBe("declined");
    expect((await getEventById(eventId))?.occupiedSeats).toBe(4);

    // 3. Cancelar medindo latência (SLA <= 10.000 ms)
    const t0 = Date.now();
    const cancelRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/cancel`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    const elapsedMs = Date.now() - t0;

    expect(cancelRes.statusCode).toBe(200);
    expect(elapsedMs).toBeLessThan(10_000);

    const body = cancelRes.json();
    expect(body.cancelledTickets).toBe(2);
    expect(body.refundedTickets).toBe(2);
    expect(body.event.status).toBe("cancelled");
    expect(body.event.occupiedSeats).toBe(0);
    expect(body.event.availableSeats).toBe(0);

    // 4. Conferir banco e GET /organizer/events/:id
    const dbEvent = await getEventById(eventId);
    expect(dbEvent?.status).toBe("cancelled");
    expect(dbEvent?.occupiedSeats).toBe(0);
    expect(dbEvent?.availableSeats).toBe(0);

    const manageJson = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(manageJson.statusCode).toBe(200);
    expect(manageJson.json().event.occupiedSeats).toBe(0);
    expect(manageJson.json().event.availableSeats).toBe(0);

    // 5. Conferir todos os 5 ingressos
    expect((await getTicketById(webConf.ticketId))?.status).toBe("refunded");
    expect((await getTicketById(apiConf.ticket.id))?.status).toBe("refunded");

    const webPendAfter = await getTicketById(webPend.ticketId);
    const apiPendAfter = await getTicketById(apiPend.ticket.id);
    expect(webPendAfter?.status).toBe("cancelled");
    expect(webPendAfter?.resolvedAt).toBeNull();
    expect(apiPendAfter?.status).toBe("cancelled");
    expect(apiPendAfter?.resolvedAt).toBeNull();

    expect((await getTicketById(webDecl.ticketId))?.status).toBe("declined");

    // 6. Conferir rótulos em português em GET /my-tickets (JSON e HTML)
    const myTicketsJson = await app.inject({
      method: "GET",
      url: "/my-tickets",
      headers: { cookie: cookiePart, accept: "application/json" },
    });
    expect(myTicketsJson.statusCode).toBe(200);
    const eventTickets = (
      myTicketsJson.json().tickets as Array<{
        ticketId: string;
        eventId: string;
        status: string;
        statusLabel: string;
      }>
    ).filter((t) => t.eventId === eventId);

    expect(eventTickets).toHaveLength(3);
    expect(
      eventTickets.find((t) => t.ticketId === webConf.ticketId)
    ).toMatchObject({ status: "refunded", statusLabel: "estornado" });
    expect(
      eventTickets.find((t) => t.ticketId === webPend.ticketId)
    ).toMatchObject({ status: "cancelled", statusLabel: "cancelado" });
    expect(
      eventTickets.find((t) => t.ticketId === webDecl.ticketId)
    ).toMatchObject({ status: "declined", statusLabel: "recusado" });

    const myTicketsHtml = await app.inject({
      method: "GET",
      url: "/my-tickets",
      headers: { cookie: cookiePart },
    });
    expect(myTicketsHtml.statusCode).toBe(200);
    expect(myTicketsHtml.body).toContain("estornado");
    expect(myTicketsHtml.body).toContain("cancelado");
    expect(myTicketsHtml.body).toContain("recusado");
  });

  it("Caso 5 (F6-CA04, CF-06): imunidade a respostas tardias do gateway (0003 aprovado e 0004 recusado) após cancelamento", async () => {
    const eventId = await createEventViaApi({
      name: "Show Resposta Tardia F6",
      capacity: 5,
      priceCents: 5000,
    });

    // 1. Comprar 1 rápido 0001 e 2 lentos (0003 aprovação tardia web + 0004 recusa tardia partner_api)
    const fastOk = await buyWebTicket(eventId, "4000000000000001");
    const slow0003 = await buyWebTicket(eventId, "4000000000000003");
    const slow0004 = await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "lento0004@partner.test",
        cardNumber: "4000000000000004",
      },
      gateway
    );

    // Aguardar apenas o rápido 0001 confirmar; 0003 e 0004 continuam pending (decide_at = +35s)
    await sleep(50);
    await gateway.resolveDueCharges();
    expect((await getTicketById(fastOk.ticketId))?.status).toBe("confirmed");
    expect((await getTicketById(slow0003.ticketId))?.status).toBe("pending");
    expect((await getTicketById(slow0004.ticket.id))?.status).toBe("pending");

    // 2. Cancelar antes de decide_at dos lentos
    const cancelRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/cancel`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().refundedTickets).toBe(1);
    expect(cancelRes.json().cancelledTickets).toBe(2);

    expect((await getTicketById(fastOk.ticketId))?.status).toBe("refunded");
    expect((await getTicketById(slow0003.ticketId))?.status).toBe("cancelled");
    expect((await getTicketById(slow0003.ticketId))?.resolvedAt).toBeNull();
    expect((await getTicketById(slow0004.ticket.id))?.status).toBe("cancelled");
    expect((await getTicketById(slow0004.ticket.id))?.resolvedAt).toBeNull();

    // 3. Disparar resolução tardia do gateway (+60s no futuro) simulando resposta após 45+ segundos
    const resolvedLate = await app.gateway.resolveDueCharges(
      new Date(Date.now() + 60_000)
    );
    const lateRefIds = resolvedLate.map((e) => e.referenceId);
    expect(lateRefIds).toContain(slow0003.ticketId);
    expect(lateRefIds).toContain(slow0004.ticket.id);

    // 4. Em payment_charges, cobranças resolveram e callbacks foram entregues sem erro
    const charge0003 = await getChargeDeliveryState(slow0003.ticketId);
    const charge0004 = await getChargeDeliveryState(slow0004.ticket.id);
    expect(charge0003).toEqual({ status: "approved", callbackDelivered: true });
    expect(charge0004).toEqual({ status: "declined", callbackDelivered: true });

    // 5. Em tickets, 0003 e 0004 PERMANECEM cancelled (resolvedAt NULL) e 0001 permanece refunded
    const after0003 = await getTicketById(slow0003.ticketId);
    const after0004 = await getTicketById(slow0004.ticket.id);
    const after0001 = await getTicketById(fastOk.ticketId);
    expect(after0003?.status).toBe("cancelled");
    expect(after0003?.resolvedAt).toBeNull();
    expect(after0004?.status).toBe("cancelled");
    expect(after0004?.resolvedAt).toBeNull();
    expect(after0001?.status).toBe("refunded");

    // 6. occupied_seats permanece 0 e availableSeats permanece 0
    const eventAfterLate = await getEventById(eventId);
    expect(eventAfterLate?.status).toBe("cancelled");
    expect(eventAfterLate?.occupiedSeats).toBe(0);
    expect(eventAfterLate?.availableSeats).toBe(0);

    // 7. GET /my-tickets continua exibindo cancelado e estornado após a resposta tardia
    const myTicketsAfter = await app.inject({
      method: "GET",
      url: "/my-tickets",
      headers: { cookie: cookiePart, accept: "application/json" },
    });
    expect(myTicketsAfter.statusCode).toBe(200);
    const lateTickets = (
      myTicketsAfter.json().tickets as Array<{
        ticketId: string;
        eventId: string;
        status: string;
        statusLabel: string;
      }>
    ).filter((t) => t.eventId === eventId);
    expect(
      lateTickets.find((t) => t.ticketId === slow0003.ticketId)
    ).toMatchObject({ status: "cancelled", statusLabel: "cancelado" });
    expect(
      lateTickets.find((t) => t.ticketId === fastOk.ticketId)
    ).toMatchObject({ status: "refunded", statusLabel: "estornado" });

    // 8. Defesa em profundidade: applyGatewayDecision direto sobre tickets já cancelados/estornados retorna false (no-op)
    const directApproved = await applyGatewayDecision({
      chargeId: "chg_late_direct_ok",
      referenceId: slow0003.ticketId,
      decision: "approved",
      resolvedAt: new Date(),
    });
    const directDeclined = await applyGatewayDecision({
      chargeId: "chg_late_direct_no",
      referenceId: slow0004.ticket.id,
      decision: "declined",
      resolvedAt: new Date(),
    });
    expect(directApproved).toBe(false);
    expect(directDeclined).toBe(false);
    expect((await getTicketById(slow0003.ticketId))?.status).toBe("cancelled");
    expect((await getTicketById(slow0004.ticket.id))?.status).toBe("cancelled");
    expect((await getEventById(eventId))?.occupiedSeats).toBe(0);
  });

  it("Caso 6 (CF-13 e CF-14): consistência pós-cancelamento nas fronteiras de Check-in e Painel/Receita", async () => {
    const eventId = await createEventViaApi({
      name: "Show Fronteiras CF13 CF14",
      capacity: 5,
      priceCents: 5000,
    });

    // 2 ingressos confirmed (1 sem check-in C6 e 1 com check-in prévio) + 1 ingresso pending (0003)
    const ticketC6 = await buyWebTicket(eventId, "4000000000000001");
    const ticketChecked = await buyWebTicket(eventId, "4000000000000001");

    await sleep(50);
    await gateway.resolveDueCharges();

    const marked = await markTicketCheckedIn(ticketChecked.ticketId, eventId);
    expect(marked?.checkedIn).toBe(true);

    await buyWebTicket(eventId, "4000000000000003");

    const statsBefore = await getEventTicketStats(eventId);
    expect(statsBefore).toMatchObject({
      confirmedCount: 2,
      pendingCount: 1,
      checkedInCount: 1,
      refundedCount: 0,
      cancelledCount: 0,
      revenueCents: 10000,
    });

    // Cancelar evento
    const cancelRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/cancel`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(cancelRes.statusCode).toBe(200);

    // Fronteira CF-13 (Check-in): seção #event-checkin exibe literalmente "Evento cancelado"
    const manageHtml = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: { cookie: cookieOrgA },
    });
    expect(manageHtml.statusCode).toBe(200);
    const checkinMatch = manageHtml.body.match(
      /<section id="event-checkin"[\s\S]*?<\/section>/
    );
    expect(checkinMatch?.[0]).toContain("Evento cancelado");

    const panelMatch = manageHtml.body.match(
      /<section id="event-panel"[\s\S]*?<\/section>/
    );
    expect(panelMatch?.[0]).toContain('data-metric="available-seats" data-value="0"');

    // findTicketByCodeWithEvent e markTicketCheckedIn refletem bloqueio de check-in
    const foundC6 = await findTicketByCodeWithEvent(ticketC6.code);
    expect(foundC6?.eventCancelled).toBe(true);
    expect(foundC6?.status).toBe("refunded");
    expect(foundC6?.checkedIn).toBe(false);

    const checkinAttempt = await markTicketCheckedIn(ticketC6.ticketId, eventId);
    expect(checkinAttempt).toBeNull();
    expect((await getTicketById(ticketC6.ticketId))?.checkedIn).toBe(false);

    // Fronteira CF-14 (Painel/Receita): 0 confirmados, 0 pendentes, 0 check-ins, 0 receita, 2 estornados, 1 cancelado, 0 vagas
    const statsAfter = await getEventTicketStats(eventId);
    expect(statsAfter).toEqual({
      confirmedCount: 0,
      pendingCount: 0,
      checkedInCount: 0,
      declinedCount: 0,
      cancelledCount: 1,
      refundedCount: 2,
      revenueCents: 0,
    });

    const seatsAfter = await getEventSeatAvailability(eventId);
    expect(seatsAfter).toEqual({
      capacity: 5,
      occupiedSeats: 0,
      availableSeats: 0,
      pendingCount: 0,
      confirmedCount: 0,
    });
  });

  it("Caso 7 (Concorrência): cancelPublishedEvent em paralelo com múltiplas compras e segundo cancelamento sem deadlock nem ingresso pending órfão", async () => {
    const eventId = await createEventViaApi({
      name: "Evento Concorrência Cancelamento F6",
      capacity: 10,
      priceCents: 5000,
    });

    const purchasePromises = Array.from({ length: 15 }, (_, idx) =>
      idx % 2 === 0
        ? purchaseTicket(
            {
              channel: "web",
              eventId,
              participantId: "acc_part",
              cardNumber: "4000000000000003",
            },
            gateway
          )
        : purchaseTicket(
            {
              channel: "partner_api",
              eventId,
              buyerEmail: `race${idx}@partner.test`,
              cardNumber: "4000000000000004",
            },
            gateway
          )
    );

    const cancel1Promise = cancelPublishedEvent(eventId, "acc_orga");
    const cancel2Promise = cancelPublishedEvent(eventId, "acc_orga");

    const [cancelResults, purchaseResults] = await Promise.all([
      Promise.allSettled([cancel1Promise, cancel2Promise]),
      Promise.allSettled(purchasePromises),
    ]);

    // Exatamente um cancelamento sucede e o outro falha com 409 event_cancelled
    const cancelFulfilled = cancelResults.filter(
      (r) => r.status === "fulfilled"
    );
    const cancelRejected = cancelResults.filter((r) => r.status === "rejected");
    expect(cancelFulfilled).toHaveLength(1);
    expect(cancelRejected).toHaveLength(1);
    expect(cancelRejected[0].reason).toBeInstanceOf(EventDomainError);
    expect((cancelRejected[0].reason as EventDomainError).code).toBe(
      "event_cancelled"
    );
    expect((cancelRejected[0].reason as EventDomainError).statusCode).toBe(409);

    // Toda compra rejeitada deve ser 404 event_not_available ou 409 sold_out (nunca erro 500/deadlock)
    for (const res of purchaseResults) {
      if (res.status === "rejected") {
        expect(res.reason).toBeInstanceOf(PurchaseDomainError);
        const err = res.reason as PurchaseDomainError;
        expect(["event_not_available", "sold_out"]).toContain(err.code);
      }
    }

    // Estado final invariante: zero ingressos pending órfãos, todos os criados viraram cancelled, occupied_seats = 0
    const persistedEvent = await getEventById(eventId);
    expect(persistedEvent?.status).toBe("cancelled");
    expect(persistedEvent?.occupiedSeats).toBe(0);
    expect(persistedEvent?.availableSeats).toBe(0);

    const ticketsAfter = await listTicketsByEventId(eventId);
    const acceptedPurchases = purchaseResults.filter(
      (r) => r.status === "fulfilled"
    );
    expect(ticketsAfter).toHaveLength(acceptedPurchases.length);
    expect(ticketsAfter.every((t) => t.status === "cancelled")).toBe(true);

    const seatsAfter = await getEventSeatAvailability(eventId);
    expect(seatsAfter?.occupiedSeats).toBe(0);
    expect(seatsAfter?.availableSeats).toBe(0);

    // Mesmo disparando resolução tardia de todas as cobranças eventualmente submetidas, todos seguem cancelled
    await app.gateway.resolveDueCharges(new Date(Date.now() + 60_000));
    const ticketsPostLate = await listTicketsByEventId(eventId);
    expect(ticketsPostLate.every((t) => t.status === "cancelled")).toBe(true);
    expect((await getEventById(eventId))?.occupiedSeats).toBe(0);
  });
});
