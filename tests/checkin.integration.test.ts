import { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import * as db from "../src/db/pool";
import { CHECKIN_MESSAGES } from "../src/services/checkin";
import {
  createSimulatedPaymentGateway,
  PaymentGateway,
} from "../src/services/gateway";
import {
  cancelEventTickets,
  getEventTicketStats,
  getTicketById,
  purchaseTicket,
  TicketStatus,
} from "../src/services/tickets";
import {
  createInMemoryCatracaDb,
  extractSessionCookie,
  isRealCatracaFullDbAvailable,
} from "./helpers/catracaTestDb";

const FUTURE_DATE =
  new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19) +
  "Z";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractCheckInSection(html: string): string {
  const match = /<section id="event-checkin"[\s\S]*?<\/section>/.exec(html);
  return match ? match[0] : "";
}

describe("F5 — Check-in integrado (F5-CA01..F5-CA06, CF-04, CF-13, R13 e concorrência)", () => {
  let app: FastifyInstance;
  let gateway: PaymentGateway;
  let useRealDb = false;
  let mockDb: ReturnType<typeof createInMemoryCatracaDb> | null = null;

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
    cookie: string;
    name: string;
    capacity: number;
    priceCents: number;
    publish?: boolean;
  }): Promise<string> {
    const createRes = await app.inject({
      method: "POST",
      url: "/organizer/events",
      headers: {
        cookie: params.cookie,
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
          cookie: params.cookie,
          accept: "application/json",
        },
      });
      expect(pubRes.statusCode).toBe(200);
    }

    return eventId;
  }

  async function purchaseWebTicket(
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

  async function forceTicketStateForTest(
    ticketId: string,
    patch: { status?: TicketStatus; checkedIn?: boolean }
  ): Promise<void> {
    if (useRealDb) {
      if (patch.status !== undefined && patch.checkedIn !== undefined) {
        await db.query(
          "UPDATE tickets SET status = $2, checked_in = $3 WHERE id = $1",
          [ticketId, patch.status, patch.checkedIn]
        );
      } else if (patch.status !== undefined) {
        await db.query("UPDATE tickets SET status = $2 WHERE id = $1", [
          ticketId,
          patch.status,
        ]);
      } else if (patch.checkedIn !== undefined) {
        await db.query("UPDATE tickets SET checked_in = $2 WHERE id = $1", [
          ticketId,
          patch.checkedIn,
        ]);
      }
      return;
    }

    const row = mockDb!.tables.tickets.get(ticketId);
    if (!row) {
      throw new Error(`Ticket ${ticketId} não encontrado no mock.`);
    }
    if (patch.status !== undefined) {
      row.status = patch.status;
    }
    if (patch.checkedIn !== undefined) {
      row.checked_in = patch.checkedIn;
    }
  }

  async function postCheckInJson(
    eventId: string,
    code: unknown,
    cookie: string = cookieOrgA
  ) {
    return app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/check-in`,
      headers: {
        ...(cookie ? { cookie } : {}),
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { code },
    });
  }

  async function postCheckInForm(
    eventId: string,
    code: string,
    cookie: string = cookieOrgA
  ) {
    return app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/check-in`,
      headers: {
        ...(cookie ? { cookie } : {}),
        "content-type": "application/x-www-form-urlencoded",
        accept: "text/html",
      },
      payload: new URLSearchParams({ code }).toString(),
    });
  }

  beforeAll(async () => {
    useRealDb = await isRealCatracaFullDbAvailable();

    let activePool = db.pool;
    if (!useRealDb) {
      mockDb = createInMemoryCatracaDb();
      activePool = mockDb.pool;
      vi.spyOn(db, "query").mockImplementation(mockDb.query);
      vi.spyOn(db, "withTransaction").mockImplementation(
        mockDb.withTransaction
      );
    }

    gateway = createSimulatedPaymentGateway(activePool, {
      delayConfig: {
        fastMinMs: 35,
        fastMaxMs: 35,
        slowMinMs: 2000,
        slowMaxMs: 2000,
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
    }
    vi.restoreAllMocks();
    await app.close();
  });

  it("F5-CA01 / CF-04: código inexistente, vazio ou de outro evento exibe 'Ingresso inválido para este evento' sem alterar registros nem vazar dados", async () => {
    const e1 = await createEventViaApi({
      cookie: cookieOrgA,
      name: "F5 Evento E1",
      capacity: 10,
      priceCents: 10000,
    });
    const e2 = await createEventViaApi({
      cookie: cookieOrgB,
      name: "F5 Outro Evento E2",
      capacity: 5,
      priceCents: 2000,
    });

    const ticketE2 = await purchaseWebTicket(e2, "4000000000000001");
    await sleep(60);
    await gateway.resolveDueCharges();

    for (const badCode of ["ZZZZZZZZ", "", "   ", ticketE2.code]) {
      const res = await postCheckInJson(e1, badCode, cookieOrgA);
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.allowed).toBe(false);
      expect(body.outcome).toBe("invalid_ticket");
      expect(body.message).toBe(CHECKIN_MESSAGES.invalid_ticket);
      expect(body.ticket).toBeNull();
      expect(JSON.stringify(body)).not.toContain(e2);
      expect(JSON.stringify(body)).not.toContain("F5 Outro Evento E2");
    }

    const storedE2 = await getTicketById(ticketE2.ticketId);
    expect(storedE2?.status).toBe("confirmed");
    expect(storedE2?.checkedIn).toBe(false);
  });

  it("F5-CA03 / CF-04: ingresso pending ou declined em evento ativo exibe 'Ingresso não confirmado' e mantém checkedIn=false", async () => {
    const e1 = await createEventViaApi({
      cookie: cookieOrgA,
      name: "F5 Nao Confirmado",
      capacity: 10,
      priceCents: 5000,
    });

    const pendingTkt = await purchaseWebTicket(e1, "4000000000000003");
    const declinedTkt = await purchaseWebTicket(e1, "4000000000000002");

    // Imediatamente enquanto ambos ainda estão pending -> pendingTkt dá Ingresso não confirmado
    const resPending = await postCheckInJson(e1, pendingTkt.code);
    expect(resPending.statusCode).toBe(200);
    expect(resPending.json()).toMatchObject({
      allowed: false,
      outcome: "ticket_not_confirmed",
      message: "Ingresso não confirmado",
      ticket: {
        ticketId: pendingTkt.ticketId,
        status: "pending",
        checkedIn: false,
      },
    });

    // Aguarda cartão rápido 0002 virar declined (enquanto 0003 segue pending)
    await sleep(60);
    const resDeclined = await postCheckInJson(e1, declinedTkt.code);
    expect(resDeclined.statusCode).toBe(200);
    expect(resDeclined.json()).toMatchObject({
      allowed: false,
      outcome: "ticket_not_confirmed",
      message: "Ingresso não confirmado",
      ticket: {
        ticketId: declinedTkt.ticketId,
        status: "declined",
        checkedIn: false,
      },
    });

    expect((await getTicketById(pendingTkt.ticketId))?.checkedIn).toBe(false);
    expect((await getTicketById(declinedTkt.ticketId))?.checkedIn).toBe(false);
  });

  it("F5-CA04 / F5-CA05 / CF-04: libera 1ª leitura (vitrine web com trim e partner_api) marcando checkedIn=true mantendo confirmed, e 2ª leitura exibe 'Ingresso já utilizado' sem duplicar contagem", async () => {
    const e1 = await createEventViaApi({
      cookie: cookieOrgA,
      name: "F5 Liberacao e Reuso",
      capacity: 10,
      priceCents: 8000,
    });

    const webTicket = await purchaseWebTicket(e1, "4000000000000001");
    const partnerPurchase = await purchaseTicket(
      {
        channel: "partner_api",
        eventId: e1,
        buyerEmail: "parceiro.f5@example.com",
        cardNumber: "4000000000000001",
      },
      gateway
    );

    // Aguarda tempo de decisão do gateway (tryResolveDueCharges no endpoint drena automaticamente)
    await sleep(60);

    // 1ª leitura web (com espaços nas bordas para validar trim)
    const resWeb1 = await postCheckInJson(e1, `  ${webTicket.code}  `);
    expect(resWeb1.statusCode).toBe(200);
    expect(resWeb1.json()).toMatchObject({
      allowed: true,
      outcome: "allowed",
      message: "Entrada liberada",
      code: webTicket.code,
      ticket: {
        ticketId: webTicket.ticketId,
        code: webTicket.code,
        eventId: e1,
        status: "confirmed",
        checkedIn: true,
      },
    });

    // 1ª leitura partner_api
    const resPartner1 = await postCheckInJson(e1, partnerPurchase.ticket.code);
    expect(resPartner1.statusCode).toBe(200);
    expect(resPartner1.json()).toMatchObject({
      allowed: true,
      outcome: "allowed",
      message: "Entrada liberada",
      code: partnerPurchase.ticket.code,
      ticket: {
        ticketId: partnerPurchase.ticket.id,
        code: partnerPurchase.ticket.code,
        eventId: e1,
        status: "confirmed",
        checkedIn: true,
      },
    });

    const statsBefore = await getEventTicketStats(e1);
    expect(statsBefore.confirmedCount).toBe(2);
    expect(statsBefore.checkedInCount).toBe(2);

    // 2ª e 3ª leituras -> Ingresso já utilizado sem alterar contagem
    for (const reusedCode of [
      webTicket.code,
      webTicket.code,
      partnerPurchase.ticket.code,
    ]) {
      const resReused = await postCheckInJson(e1, reusedCode);
      expect(resReused.statusCode).toBe(200);
      expect(resReused.json()).toMatchObject({
        allowed: false,
        outcome: "already_checked_in",
        message: "Ingresso já utilizado",
        ticket: {
          status: "confirmed",
          checkedIn: true,
        },
      });
    }

    const statsAfter = await getEventTicketStats(e1);
    expect(statsAfter.confirmedCount).toBe(2);
    expect(statsAfter.checkedInCount).toBe(2);

    const storedWeb = await getTicketById(webTicket.ticketId);
    expect(storedWeb?.channel).toBe("web");
    expect(storedWeb?.status).toBe("confirmed");
    expect(storedWeb?.checkedIn).toBe(true);

    const storedPartner = await getTicketById(partnerPurchase.ticket.id);
    expect(storedPartner?.channel).toBe("partner_api");
    expect(storedPartner?.participantId).toBeNull();
    expect(storedPartner?.status).toBe("confirmed");
    expect(storedPartner?.checkedIn).toBe(true);
  });

  it("F5-CA02 / CF-13 / F5-CA06: evento cancelado substitui campo na UI e aplica precedência estrita 1 > 2 > 3 > 4", async () => {
    const eActive = await createEventViaApi({
      cookie: cookieOrgA,
      name: "F5 Evento Ativo Precedencia",
      capacity: 10,
      priceCents: 4000,
    });
    const eCancelled = await createEventViaApi({
      cookie: cookieOrgA,
      name: "F5 Evento Cancelado",
      capacity: 10,
      priceCents: 6000,
    });

    // Ingressos no evento que será cancelado: C6 (confirmed -> refunded) e C5 (pending -> cancelled)
    const c6 = await purchaseWebTicket(eCancelled, "4000000000000001");
    await sleep(60);
    await gateway.resolveDueCharges();
    const c5 = await purchaseWebTicket(eCancelled, "4000000000000003");

    // Ingressos no evento ativo: um confirmed (para testar 1 > 2) e um declined (para testar 3 > 4)
    const otherEventTicket = await purchaseWebTicket(
      eActive,
      "4000000000000001"
    );
    const declinedTicket = await purchaseWebTicket(eActive, "4000000000000002");
    await sleep(60);
    await gateway.resolveDueCharges();

    // Cancelar eCancelled e transicionar ingressos via primitiva F3 (simula estado pós-F6 / CF-13)
    const cancelRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eCancelled}/cancel`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(cancelRes.statusCode).toBe(200);

    await db.withTransaction(async (client) => {
      await cancelEventTickets(eCancelled, client);
    });

    // GET /organizer/events/:id exibe 'Evento cancelado' no lugar do formulário
    const manageCancelled = await app.inject({
      method: "GET",
      url: `/organizer/events/${eCancelled}`,
      headers: { cookie: cookieOrgA, accept: "text/html" },
    });
    expect(manageCancelled.statusCode).toBe(200);
    const cancelledSection = extractCheckInSection(manageCancelled.body);
    expect(cancelledSection).toContain("Evento cancelado");
    expect(cancelledSection).not.toContain("<form");

    // 2 > 3 (CF-13): ingresso refunded (C6) e ingresso cancelled (C5) -> 'Evento cancelado' (nunca 'Ingresso não confirmado')
    for (const code of [c6.code, c5.code]) {
      const res = await postCheckInJson(eCancelled, code);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        allowed: false,
        outcome: "event_cancelled",
        message: "Evento cancelado",
      });
    }
    expect((await getTicketById(c6.ticketId))?.checkedIn).toBe(false);
    expect((await getTicketById(c5.ticketId))?.checkedIn).toBe(false);

    // 1 > 2: código inexistente e código de outro evento submetidos ao evento cancelado -> 'Ingresso inválido para este evento'
    for (const badCode of ["ZZZZZZZZ", otherEventTicket.code]) {
      const res = await postCheckInJson(eCancelled, badCode);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        allowed: false,
        outcome: "invalid_ticket",
        message: "Ingresso inválido para este evento",
        ticket: null,
      });
    }

    // 2 > 4: ingresso de evento cancelado que já tinha checked_in=true -> 'Evento cancelado' (nunca 'Ingresso já utilizado')
    await forceTicketStateForTest(c6.ticketId, {
      status: "confirmed",
      checkedIn: true,
    });
    const res2Over4 = await postCheckInJson(eCancelled, c6.code);
    expect(res2Over4.statusCode).toBe(200);
    expect(res2Over4.json()).toMatchObject({
      allowed: false,
      outcome: "event_cancelled",
      message: "Evento cancelado",
    });

    // 3 > 4: em evento ativo, ingresso não confirmado (declined) com checked_in=true -> 'Ingresso não confirmado'
    await forceTicketStateForTest(declinedTicket.ticketId, { checkedIn: true });
    const res3Over4 = await postCheckInJson(eActive, declinedTicket.code);
    expect(res3Over4.statusCode).toBe(200);
    expect(res3Over4.json()).toMatchObject({
      allowed: false,
      outcome: "ticket_not_confirmed",
      message: "Ingresso não confirmado",
    });
    await forceTicketStateForTest(declinedTicket.ticketId, {
      checkedIn: false,
    });
  });

  it("R13: bloqueia visitante (401), participante (403), Organizador B (403) e evento inexistente (404) sem alterar ingresso nem vazar dados", async () => {
    const e1 = await createEventViaApi({
      cookie: cookieOrgA,
      name: "F5 Evento Privado OrgA",
      capacity: 5,
      priceCents: 9000,
    });

    const ticket = await purchaseWebTicket(e1, "4000000000000001");
    await sleep(60);
    await gateway.resolveDueCharges();

    // Visitante (JSON e HTML) -> 401
    const visitorJson = await postCheckInJson(e1, ticket.code, "");
    expect(visitorJson.statusCode).toBe(401);
    expect(visitorJson.json().error).toBe("unauthorized");

    const visitorHtml = await postCheckInForm(e1, ticket.code, "");
    expect(visitorHtml.statusCode).toBe(401);
    expect(visitorHtml.body).not.toContain("F5 Evento Privado OrgA");

    // Participante (JSON e HTML) -> 403
    const partJson = await postCheckInJson(e1, ticket.code, cookiePart);
    expect(partJson.statusCode).toBe(403);
    expect(partJson.json().error).toBe("forbidden");

    const partHtml = await postCheckInForm(e1, ticket.code, cookiePart);
    expect(partHtml.statusCode).toBe(403);
    expect(partHtml.body).not.toContain("F5 Evento Privado OrgA");

    // Organizador B (JSON e HTML) -> 403
    const orgBJson = await postCheckInJson(e1, ticket.code, cookieOrgB);
    expect(orgBJson.statusCode).toBe(403);
    expect(orgBJson.json().error).toBe("forbidden");
    expect(orgBJson.body).not.toContain("F5 Evento Privado OrgA");
    expect(orgBJson.body).not.toContain(ticket.code);

    const orgBHtml = await postCheckInForm(e1, ticket.code, cookieOrgB);
    expect(orgBHtml.statusCode).toBe(403);
    expect(orgBHtml.body).not.toContain("F5 Evento Privado OrgA");
    expect(orgBHtml.body).not.toContain(ticket.code);

    // Evento inexistente (JSON e HTML) -> 404
    const notFoundJson = await postCheckInJson(
      "evt_inexistente_f5",
      ticket.code,
      cookieOrgA
    );
    expect(notFoundJson.statusCode).toBe(404);
    expect(notFoundJson.json().error).toBe("not_found");

    const notFoundHtml = await postCheckInForm(
      "evt_inexistente_f5",
      ticket.code,
      cookieOrgA
    );
    expect(notFoundHtml.statusCode).toBe(404);

    // Ingresso segue intacto (checked_in = false)
    const stored = await getTicketById(ticket.ticketId);
    expect(stored?.status).toBe("confirmed");
    expect(stored?.checkedIn).toBe(false);
  });

  it("Concorrência (F5-CA04 / F5-CA05): 10 leituras simultâneas do mesmo ingresso confirmado resultam em exatamente 1 'Entrada liberada' e 9 'Ingresso já utilizado'", async () => {
    const e1 = await createEventViaApi({
      cookie: cookieOrgA,
      name: "F5 Concorrencia",
      capacity: 10,
      priceCents: 7500,
    });

    const ticket = await purchaseWebTicket(e1, "4000000000000001");
    await sleep(60);
    await gateway.resolveDueCharges();

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        postCheckInJson(e1, ticket.code, cookieOrgA)
      )
    );

    for (const res of responses) {
      expect(res.statusCode).toBe(200);
    }

    const bodies = responses.map((r) => r.json());
    const allowedCount = bodies.filter(
      (b) => b.allowed === true && b.message === "Entrada liberada"
    ).length;
    const alreadyUsedCount = bodies.filter(
      (b) => b.allowed === false && b.message === "Ingresso já utilizado"
    ).length;

    expect(allowedCount).toBe(1);
    expect(alreadyUsedCount).toBe(9);

    const stored = await getTicketById(ticket.ticketId);
    expect(stored?.status).toBe("confirmed");
    expect(stored?.checkedIn).toBe(true);

    const stats = await getEventTicketStats(e1);
    expect(stats.checkedInCount).toBe(1);
  });

  it("Fluxo HTML SSR (form POST /organizer/events/:id/check-in): exibe exatamente as 5 mensagens literais na página de gestão", async () => {
    const eActive = await createEventViaApi({
      cookie: cookieOrgA,
      name: "F5 SSR Ativo",
      capacity: 10,
      priceCents: 3000,
    });
    const eCancelled = await createEventViaApi({
      cookie: cookieOrgA,
      name: "F5 SSR Cancelado",
      capacity: 5,
      priceCents: 3000,
    });

    const okTicket = await purchaseWebTicket(eActive, "4000000000000001");
    const declinedTicket = await purchaseWebTicket(eActive, "4000000000000002");
    const cancelledEventTicket = await purchaseWebTicket(
      eCancelled,
      "4000000000000001"
    );
    await sleep(60);
    await gateway.resolveDueCharges();

    await app.inject({
      method: "POST",
      url: `/organizer/events/${eCancelled}/cancel`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    await db.withTransaction(async (client) => {
      await cancelEventTickets(eCancelled, client);
    });

    // GET inicial exibe formulário de check-in
    const manageRes = await app.inject({
      method: "GET",
      url: `/organizer/events/${eActive}`,
      headers: { cookie: cookieOrgA, accept: "text/html" },
    });
    expect(manageRes.statusCode).toBe(200);
    const initialSection = extractCheckInSection(manageRes.body);
    expect(initialSection).toContain(
      `action="/organizer/events/${eActive}/check-in"`
    );
    expect(initialSection).toContain('name="code"');

    // 1. Entrada liberada
    const htmlAllowed = await postCheckInForm(eActive, okTicket.code);
    expect(htmlAllowed.statusCode).toBe(200);
    expect(extractCheckInSection(htmlAllowed.body)).toContain(
      "Entrada liberada"
    );

    // 2. Ingresso já utilizado
    const htmlUsed = await postCheckInForm(eActive, okTicket.code);
    expect(htmlUsed.statusCode).toBe(200);
    expect(extractCheckInSection(htmlUsed.body)).toContain(
      "Ingresso já utilizado"
    );

    // 3. Ingresso não confirmado
    const htmlNotConfirmed = await postCheckInForm(
      eActive,
      declinedTicket.code
    );
    expect(htmlNotConfirmed.statusCode).toBe(200);
    expect(extractCheckInSection(htmlNotConfirmed.body)).toContain(
      "Ingresso não confirmado"
    );

    // 4. Ingresso inválido para este evento
    const htmlInvalid = await postCheckInForm(eActive, "ZZZZZZZZ");
    expect(htmlInvalid.statusCode).toBe(200);
    expect(extractCheckInSection(htmlInvalid.body)).toContain(
      "Ingresso inválido para este evento"
    );

    // 5. Evento cancelado (POST direto em evento cancelado com ingresso do evento)
    const htmlCancelled = await postCheckInForm(
      eCancelled,
      cancelledEventTicket.code
    );
    expect(htmlCancelled.statusCode).toBe(200);
    const cancelledPostSection = extractCheckInSection(htmlCancelled.body);
    expect(cancelledPostSection).toContain("Evento cancelado");
    expect(cancelledPostSection).not.toContain("<form");
  });
});
