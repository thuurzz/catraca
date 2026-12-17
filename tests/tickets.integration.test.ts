import { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import * as db from "../src/db/pool";
import { cancelEvent } from "../src/services/events";
import {
  createSimulatedPaymentGateway,
  PaymentGateway,
} from "../src/services/gateway";
import {
  applyGatewayDecision,
  cancelEventTickets,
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

describe("F3 — Fluxo integrado de Compras e Vagas (F3-CA01..F3-CA08, CF-01, CF-02, CF-03, CF-12 e contratos Wave 2)", () => {
  let app: FastifyInstance;
  let gateway: PaymentGateway;
  let useRealDb = false;

  const createdEventIds: string[] = [];
  const createdEmails: string[] = [];
  const createdTicketIds: string[] = [];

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

  async function createEventViaApi(params: {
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
          cookie: cookieOrgA,
          accept: "application/json",
        },
      });
      expect(pubRes.statusCode).toBe(200);
    }

    return eventId;
  }

  beforeAll(async () => {
    useRealDb = await isRealCatracaFullDbAvailable();

    let activePool = db.pool;
    if (!useRealDb) {
      const mock = createInMemoryCatracaDb();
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
      if (createdTicketIds.length > 0) {
        await db.query(
          "DELETE FROM payment_charges WHERE reference_id = ANY($1::text[])",
          [createdTicketIds]
        );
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
      for (const email of createdEmails) {
        await db.query("DELETE FROM accounts WHERE email = $1", [email]);
      }
      await db.closePool();
    } else {
      vi.restoreAllMocks();
    }
    await app.close();
  });

  it("F3-CA01 + F3-CA03 + CF-01: recusa inexistente/draft/cancelled (404), libera após publicar e compra nasce pending sem bloquear", async () => {
    const draftId = await createEventViaApi({
      name: "Evento Draft CF01",
      capacity: 3,
      priceCents: 10000,
      publish: false,
    });

    const cancelledId = await createEventViaApi({
      name: "Evento Cancelado CA03",
      capacity: 3,
      priceCents: 8000,
      publish: true,
    });
    const cancelRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${cancelledId}/cancel`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(cancelRes.statusCode).toBe(200);

    for (const target of ["evt_inexistente_000", draftId, cancelledId]) {
      const res = await app.inject({
        method: "POST",
        url: `/events/${target}/purchase`,
        headers: {
          cookie: cookiePart,
          "content-type": "application/json",
          accept: "application/json",
        },
        payload: { cardNumber: "4000000000000001" },
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toBe("event_not_available");
    }

    // Publica draft e compra com cartão lento (0003) + quantity: 5 -> cria apenas 1 ingresso e responde imediatamente
    const pubRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${draftId}/publish`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(pubRes.statusCode).toBe(200);

    const t0 = Date.now();
    const buyRes = await app.inject({
      method: "POST",
      url: `/events/${draftId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000003", quantity: 5 },
    });
    const elapsedMs = Date.now() - t0;

    expect(buyRes.statusCode).toBe(202);
    expect(elapsedMs).toBeLessThan(1000);
    const body = buyRes.json();
    expect(body.ticketId).toMatch(/^tkt_[0-9a-f]{12}$/);
    expect(body.code).toHaveLength(8);
    expect(body.eventId).toBe(draftId);
    expect(body.status).toBe("pending");
    expect(body.priceCents).toBe(10000);
    expect(body.checkedIn).toBe(false);
    createdTicketIds.push(body.ticketId);

    const seats = await getEventSeatAvailability(draftId);
    expect(seats).toEqual({
      capacity: 3,
      occupiedSeats: 1,
      availableSeats: 2,
      pendingCount: 1,
      confirmedCount: 0,
    });

    // Fluxo HTML form -> 303 para /my-tickets
    const htmlBuy = await app.inject({
      method: "POST",
      url: `/events/${draftId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        cardNumber: "4000000000000001",
      }).toString(),
    });
    expect(htmlBuy.statusCode).toBe(303);
    expect(htmlBuy.headers.location).toBe("/my-tickets");
  });

  it("F3-CA02: rejeita cartões inválidos com 422 antes de criar ingresso, cobrança ou alterar vagas", async () => {
    const eventId = await createEventViaApi({
      name: "Show Cartão Inválido CA02",
      capacity: 2,
      priceCents: 7500,
    });

    const invalidCards = [
      "",
      "123",
      "400000000000001",
      "40000000000000001",
      "4000-0000-0000-0001",
      "abcd000000000001",
    ];

    for (const cardNumber of invalidCards) {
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
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toBe("invalid_request");
      expect(res.json().reason).toBe("invalid_card_number");
    }

    // HTML form também retorna 422
    const htmlBad = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({ cardNumber: "123" }).toString(),
    });
    expect(htmlBad.statusCode).toBe(422);
    expect(htmlBad.body).toContain("16 dígitos");

    const tickets = await listTicketsByEventId(eventId);
    expect(tickets).toHaveLength(0);
    const seats = await getEventSeatAvailability(eventId);
    expect(seats?.occupiedSeats).toBe(0);
    expect(seats?.availableSeats).toBe(2);
  });

  it("F3-CA04 + CF-03 + guarda R11: 0001 confirma mantendo vaga, 0002/0004 recusam liberando vaga e decisão tardia após cancelamento é ignorada", async () => {
    const eventId = await createEventViaApi({
      name: "Show Gateway CA04",
      capacity: 2,
      priceCents: 10000,
    });

    // 1. Cartão 0001 (fast approved)
    const buyOk = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000001" },
    });
    expect(buyOk.statusCode).toBe(202);
    const tOkId = buyOk.json().ticketId as string;
    createdTicketIds.push(tOkId);

    // 2. Cartão 0002 (fast declined)
    const buyDeclined = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000002" },
    });
    expect(buyDeclined.statusCode).toBe(202);
    const tDeclinedId = buyDeclined.json().ticketId as string;
    createdTicketIds.push(tDeclinedId);

    // Ambas ocupando as 2 vagas enquanto pending
    expect((await getEventSeatAvailability(eventId))?.occupiedSeats).toBe(2);

    // Aguarda atraso curto do teste -> resolve 0001 (confirmed) e 0002 (declined)
    await sleep(70);
    await gateway.resolveDueCharges();

    const tOkAfter = await getTicketById(tOkId);
    const tDecAfter = await getTicketById(tDeclinedId);
    expect(tOkAfter?.status).toBe("confirmed");
    expect(tOkAfter?.resolvedAt).not.toBeNull();
    expect(tDecAfter?.status).toBe("declined");
    expect(tDecAfter?.resolvedAt).not.toBeNull();

    // Vaga do 0001 mantida, vaga do 0002 liberada -> occupied = 1, available = 1
    expect(await getEventSeatAvailability(eventId)).toEqual({
      capacity: 2,
      occupiedSeats: 1,
      availableSeats: 1,
      pendingCount: 0,
      confirmedCount: 1,
    });

    // Idempotência: reentregar decisão declined não decrementa occupied_seats novamente
    const dupApplied = await applyGatewayDecision({
      chargeId: "chg_dup",
      referenceId: tDeclinedId,
      decision: "declined",
      resolvedAt: new Date(),
    });
    expect(dupApplied).toBe(false);
    const evtAfterDup = await db.query<{ occupied_seats: number }>(
      "SELECT occupied_seats FROM events WHERE id = $1",
      [eventId]
    );
    expect(Number(evtAfterDup.rows[0].occupied_seats)).toBe(1);

    // 3. Cartão lento recusado (0004): permanece pending em t+15s e libera vaga em t+45s
    const buySlowDeclined = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000004" },
    });
    expect(buySlowDeclined.statusCode).toBe(202);
    const tSlowId = buySlowDeclined.json().ticketId as string;
    createdTicketIds.push(tSlowId);

    // Antes do prazo lento (250ms): ainda pending e ocupando a 2ª vaga
    await sleep(60);
    await gateway.resolveDueCharges();
    expect((await getTicketById(tSlowId))?.status).toBe("pending");
    expect((await getEventSeatAvailability(eventId))?.occupiedSeats).toBe(2);

    // Após o prazo lento (250ms): vira declined e libera vaga
    await sleep(230);
    await gateway.resolveDueCharges();
    expect((await getTicketById(tSlowId))?.status).toBe("declined");
    expect((await getEventSeatAvailability(eventId))?.occupiedSeats).toBe(1);

    // 4. Guarda R11: evento com ingresso pending (0003) cancelado antes da resposta tardia
    const guardEventId = await createEventViaApi({
      name: "Evento Guarda R11",
      capacity: 2,
      priceCents: 5000,
    });
    const buyGuard = await app.inject({
      method: "POST",
      url: `/events/${guardEventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000003" },
    });
    expect(buyGuard.statusCode).toBe(202);
    const tGuardId = buyGuard.json().ticketId as string;
    createdTicketIds.push(tGuardId);

    const cancelCounts = await db.withTransaction(async (client) => {
      await cancelEvent(guardEventId, "acc_orga", client);
      return cancelEventTickets(guardEventId, client);
    });
    expect(cancelCounts).toEqual({ cancelledCount: 1, refundedCount: 0 });

    // Chega resposta tardia de aprovação do cartão 0003 após o prazo lento
    await sleep(280);
    await gateway.resolveDueCharges();

    const guardTicketAfter = await getTicketById(tGuardId);
    expect(guardTicketAfter?.status).toBe("cancelled");
    const guardSeats = await getEventSeatAvailability(guardEventId);
    expect(guardSeats?.availableSeats).toBe(0);
  });

  it("F3-CA05: quando esgotado (inclusive por pending), vitrine exibe 'Ingressos esgotados' e POST retorna 409 sold_out", async () => {
    const eventId = await createEventViaApi({
      name: "Show Esgotado CA05",
      capacity: 1,
      priceCents: 6000,
    });

    const first = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000004" },
    });
    expect(first.statusCode).toBe(202);
    createdTicketIds.push(first.json().ticketId);

    // Vitrine HTML exibe "Ingressos esgotados" e não exibe formulário de compra deste evento
    const showcase = await app.inject({
      method: "GET",
      url: "/",
      headers: { cookie: cookiePart },
    });
    expect(showcase.statusCode).toBe(200);
    expect(showcase.body).toContain("Ingressos esgotados");
    expect(showcase.body).not.toContain(`/events/${eventId}/purchase`);

    // POST JSON -> 409 sold_out
    const secondJson = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000001" },
    });
    expect(secondJson.statusCode).toBe(409);
    expect(secondJson.json()).toEqual({
      error: "sold_out",
      message: "Ingressos esgotados",
    });

    // POST HTML -> 409 contendo literalmente "Ingressos esgotados"
    const secondHtml = await app.inject({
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
    expect(secondHtml.statusCode).toBe(409);
    expect(secondHtml.body).toContain("Ingressos esgotados");
  });

  it("F3-CA07 + CF-12: Meus ingressos isola por participante, exclui partner_api, atualiza status no reload e bloqueia 401/403", async () => {
    const newEmail = `part.f3.${Date.now()}@catraca.test`;
    createdEmails.push(newEmail);

    const regRes = await app.inject({
      method: "POST",
      url: "/register",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Participante Novo F3",
        email: newEmail,
        password: "senha-nova",
      },
    });
    expect(regRes.statusCode).toBe(201);
    const cookieNew = extractSessionCookie(regRes.headers["set-cookie"]).cookiePair;

    const eventId = await createEventViaApi({
      name: "Noite do Samba CA07",
      capacity: 5,
      priceCents: 9000,
    });

    const newOk = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookieNew,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000001" },
    });
    expect(newOk.statusCode).toBe(202);
    const codeNewOk = newOk.json().code as string;
    createdTicketIds.push(newOk.json().ticketId);

    const newNo = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookieNew,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000002" },
    });
    expect(newNo.statusCode).toBe(202);
    const codeNewNo = newNo.json().code as string;
    createdTicketIds.push(newNo.json().ticketId);

    const otherPart = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000001" },
    });
    expect(otherPart.statusCode).toBe(202);
    const codeOther = otherPart.json().code as string;
    createdTicketIds.push(otherPart.json().ticketId);

    const partnerPurchase = await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "  Parceiro@Example.COM ",
        cardNumber: "4000000000000001",
      },
      gateway
    );
    expect(partnerPurchase.ticket.participantId).toBeNull();
    expect(partnerPurchase.ticket.buyerEmail).toBe("parceiro@example.com");
    expect(partnerPurchase.ticket.channel).toBe("partner_api");
    const codePartner = partnerPurchase.ticket.code;
    createdTicketIds.push(partnerPurchase.ticket.id);

    // Todos os 4 códigos são distintos
    expect(new Set([codeNewOk, codeNewNo, codeOther, codePartner]).size).toBe(4);

    // /my-tickets imediato: status pendente, apenas ingressos do participante novo
    const myBefore = await app.inject({
      method: "GET",
      url: "/my-tickets",
      headers: { cookie: cookieNew },
    });
    expect(myBefore.statusCode).toBe(200);
    expect(myBefore.body).toContain("Noite do Samba CA07");
    expect(myBefore.body).toContain(codeNewOk);
    expect(myBefore.body).toContain(codeNewNo);
    expect(myBefore.body).toContain("pendente");
    expect(myBefore.body).not.toContain(codeOther);
    expect(myBefore.body).not.toContain(codePartner);

    // Após resolução do gateway: recarregar /my-tickets exibe confirmado e recusado
    await sleep(70);
    await gateway.resolveDueCharges();

    const myAfterHtml = await app.inject({
      method: "GET",
      url: "/my-tickets",
      headers: { cookie: cookieNew },
    });
    expect(myAfterHtml.statusCode).toBe(200);
    expect(myAfterHtml.body).toContain("confirmado");
    expect(myAfterHtml.body).toContain("recusado");

    const myAfterJson = await app.inject({
      method: "GET",
      url: "/my-tickets",
      headers: { cookie: cookieNew, accept: "application/json" },
    });
    expect(myAfterJson.statusCode).toBe(200);
    const jsonTickets = myAfterJson.json().tickets as Array<{
      code: string;
      status: string;
      statusLabel: string;
    }>;
    expect(jsonTickets).toHaveLength(2);
    expect(jsonTickets.find((t) => t.code === codeNewOk)?.statusLabel).toBe(
      "confirmado"
    );
    expect(jsonTickets.find((t) => t.code === codeNewNo)?.statusLabel).toBe(
      "recusado"
    );

    // Controle de acesso: visitante -> 401; organizador -> 403
    expect(
      (await app.inject({ method: "GET", url: "/my-tickets" })).statusCode
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/my-tickets",
          headers: { cookie: cookieOrgA },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/events/${eventId}/purchase`,
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          payload: { cardNumber: "4000000000000001" },
        })
      ).statusCode
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/events/${eventId}/purchase`,
          headers: {
            cookie: cookieOrgA,
            "content-type": "application/json",
            accept: "application/json",
          },
          payload: { cardNumber: "4000000000000001" },
        })
      ).statusCode
    ).toBe(403);
  });

  it("F3-CA08 + CF-02: snapshot imutável de preço e sincronia de lotação com edição da F1", async () => {
    const eventId = await createEventViaApi({
      name: "Show Preço e Lotação",
      capacity: 2,
      priceCents: 10000,
    });

    const first = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000001" },
    });
    expect(first.statusCode).toBe(202);
    const tOldId = first.json().ticketId as string;
    createdTicketIds.push(tOldId);

    const second = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000003" },
    });
    expect(second.statusCode).toBe(202);
    createdTicketIds.push(second.json().ticketId);

    // CF-02: reduzir lotação para 1 (< 2 ocupadas) -> 422 capacity_below_occupied
    const reduceRes = await app.inject({
      method: "PATCH",
      url: `/organizer/events/${eventId}`,
      headers: {
        cookie: cookieOrgA,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Show Preço e Lotação",
        startsAt: FUTURE_DATE,
        location: "Bar Central",
        capacity: 1,
        priceCents: 10000,
      },
    });
    expect(reduceRes.statusCode).toBe(422);
    expect(reduceRes.json().error).toBe("capacity_below_occupied");

    // Aumentar lotação para 3 e alterar preço para 15000 -> 200
    const editRes = await app.inject({
      method: "PATCH",
      url: `/organizer/events/${eventId}`,
      headers: {
        cookie: cookieOrgA,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Show Preço e Lotação",
        startsAt: FUTURE_DATE_2,
        location: "Bar Central",
        capacity: 3,
        priceCents: 15000,
      },
    });
    expect(editRes.statusCode).toBe(200);
    expect(editRes.json().event.availableSeats).toBe(1);

    // 3ª compra liberada com novo preço 15000
    const third = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000001" },
    });
    expect(third.statusCode).toBe(202);
    const tNewId = third.json().ticketId as string;
    createdTicketIds.push(tNewId);

    // F3-CA08: snapshot antigo permanece 10000, novo grava 15000
    expect((await getTicketById(tOldId))?.priceCents).toBe(10000);
    expect((await getTicketById(tNewId))?.priceCents).toBe(15000);
  });

  it("Contratos Wave 2 (D3 Check-in, D5 Cancelamento, D7 Painel, D9 API de Parceiros)", async () => {
    const eventId = await createEventViaApi({
      name: "Evento Wave 2 Contratos",
      capacity: 5,
      priceCents: 10000,
    });

    // D9: validação de buyerEmail inválido no canal partner_api -> 422 sem tocar no banco
    await expect(
      purchaseTicket(
        {
          channel: "partner_api",
          eventId,
          buyerEmail: "email-invalido",
          cardNumber: "4000000000000001",
        },
        gateway
      )
    ).rejects.toMatchObject({
      code: "invalid_request",
      statusCode: 422,
      reason: "invalid_buyer_email",
    });

    // 1 compra web (0001 -> confirmed @ 10000), 1 partner_api (0002 -> declined), 1 web (0003 -> pending)
    const pWeb = await purchaseTicket(
      {
        channel: "web",
        eventId,
        participantId: "acc_part",
        cardNumber: "4000000000000001",
      },
      gateway
    );
    const pPartnerDeclined = await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "recusado@parceiro.test",
        cardNumber: "4000000000000002",
      },
      gateway
    );
    const pSlowPending = await purchaseTicket(
      {
        channel: "web",
        eventId,
        participantId: "acc_part",
        cardNumber: "4000000000000003",
      },
      gateway
    );
    createdTicketIds.push(
      pWeb.ticket.id,
      pPartnerDeclined.ticket.id,
      pSlowPending.ticket.id
    );

    // Resolve apenas os rápidos (40ms < 250ms do cartão lento 0003)
    await sleep(70);
    await gateway.resolveDueCharges();

    // Edita preço para 15000 e faz 1 compra partner_api confirmada @ 15000
    const reprice = await app.inject({
      method: "PATCH",
      url: `/organizer/events/${eventId}`,
      headers: {
        cookie: cookieOrgA,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Evento Wave 2 Contratos",
        startsAt: FUTURE_DATE_2,
        location: "Bar Central",
        capacity: 5,
        priceCents: 15000,
      },
    });
    expect(reprice.statusCode).toBe(200);

    const pPartnerConfirmed = await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "ok@parceiro.test",
        cardNumber: "4000000000000001",
      },
      gateway
    );
    createdTicketIds.push(pPartnerConfirmed.ticket.id);
    await sleep(70);
    await gateway.resolveDueCharges();

    // D3: findTicketByCodeWithEvent e markTicketCheckedIn
    const found = await findTicketByCodeWithEvent(pPartnerConfirmed.ticket.code);
    expect(found).not.toBeNull();
    expect(found?.id).toBe(pPartnerConfirmed.ticket.id);
    expect(found?.eventName).toBe("Evento Wave 2 Contratos");
    expect(found?.eventCancelled).toBe(false);
    expect(found?.status).toBe("confirmed");
    expect(found?.checkedIn).toBe(false);

    // Check-in em ingresso pending retorna null
    expect(
      await markTicketCheckedIn(pSlowPending.ticket.id, eventId)
    ).toBeNull();

    // Primeiro check-in em ingresso confirmed marca checkedIn = true mantendo status = confirmed
    const checked = await markTicketCheckedIn(pPartnerConfirmed.ticket.id, eventId);
    expect(checked?.checkedIn).toBe(true);
    expect(checked?.status).toBe("confirmed");

    // Segundo check-in no mesmo ingresso retorna null
    expect(
      await markTicketCheckedIn(pPartnerConfirmed.ticket.id, eventId)
    ).toBeNull();

    // D7: getEventTicketStats consolida vitrine + API e receita pelos snapshots (10000 + 15000 = 25000)
    const statsBeforeCancel = await getEventTicketStats(eventId);
    expect(statsBeforeCancel).toEqual({
      confirmedCount: 2,
      pendingCount: 1,
      checkedInCount: 1,
      declinedCount: 1,
      cancelledCount: 0,
      refundedCount: 0,
      revenueCents: 25000,
    });

    // D5: cancelEventTickets transiciona confirmed->refunded, pending->cancelled e preserva declined
    const cancelSummary = await db.withTransaction(async (client) => {
      await cancelEvent(eventId, "acc_orga", client);
      return cancelEventTickets(eventId, client);
    });
    expect(cancelSummary).toEqual({
      cancelledCount: 1,
      refundedCount: 2,
    });

    expect((await getTicketById(pWeb.ticket.id))?.status).toBe("refunded");
    expect((await getTicketById(pPartnerConfirmed.ticket.id))?.status).toBe(
      "refunded"
    );
    expect((await getTicketById(pSlowPending.ticket.id))?.status).toBe(
      "cancelled"
    );
    expect((await getTicketById(pPartnerDeclined.ticket.id))?.status).toBe(
      "declined"
    );

    const statsAfterCancel = await getEventTicketStats(eventId);
    expect(statsAfterCancel).toEqual({
      confirmedCount: 0,
      pendingCount: 0,
      checkedInCount: 0,
      declinedCount: 1,
      cancelledCount: 1,
      refundedCount: 2,
      revenueCents: 0,
    });

    // Check-in em evento cancelado retorna null e PurchaseDomainError continua instanciável
    expect(await markTicketCheckedIn(pWeb.ticket.id, eventId)).toBeNull();
    expect(new PurchaseDomainError("sold_out", 409, "Ingressos esgotados")).toBeInstanceOf(
      PurchaseDomainError
    );
  });
});
