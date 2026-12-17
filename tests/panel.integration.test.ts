import { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import * as db from "../src/db/pool";
import { cancelEvent } from "../src/services/events";
import {
  createSimulatedPaymentGateway,
  PaymentGateway,
} from "../src/services/gateway";
import type { EventPanelMetrics } from "../src/services/panel";
import {
  cancelEventTickets,
  markTicketCheckedIn,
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

function assertPanelHtmlMatches(html: string, expected: EventPanelMetrics) {
  expect(html).toContain(`id="event-panel"`);
  expect(html).toContain("Confirmados");
  expect(html).toContain("Pendentes");
  expect(html).toContain("Check-ins");
  expect(html).toContain("Vagas disponíveis");
  expect(html).toContain("Receita");
  expect(html).toContain("Estornados");
  expect(html).toContain(
    `data-metric="confirmed" data-value="${expected.confirmed}"`
  );
  expect(html).toContain(
    `data-metric="pending" data-value="${expected.pending}"`
  );
  expect(html).toContain(
    `data-metric="checkins" data-value="${expected.checkIns}"`
  );
  expect(html).toContain(
    `data-metric="available-seats" data-value="${expected.availableSeats}"`
  );
  expect(html).toContain(
    `data-metric="revenue" data-value="${expected.revenueCents}"`
  );
  expect(html).toContain(`<dd>${expected.revenueFormatted}</dd>`);
  expect(html).toContain(
    `data-metric="refunded" data-value="${expected.refunded}"`
  );
}

describe("F7 — Integração completa do Painel (F7-CA01..F7-CA04, CF-07, CF-08, CF-14 e R13)", () => {
  let app: FastifyInstance;
  let gateway: PaymentGateway;
  let useRealDb = false;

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

  async function fetchPanelJson(eventId: string, cookie: string = cookieOrgA) {
    const res = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: {
        cookie,
        accept: "application/json",
      },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as {
      event: { id: string; availableSeats: number; occupiedSeats: number };
      manageUrl: string;
      panel: EventPanelMetrics;
    };
  }

  async function fetchPanelHtml(eventId: string, cookie: string = cookieOrgA) {
    const res = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    return res.body;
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
      await db.closePool();
    } else {
      vi.restoreAllMocks();
    }
    await app.close();
  });

  it("F7-CA01 + CF-07: exibe os 6 indicadores iniciais corretos em HTML e JSON para evento novo", async () => {
    const eventId = await createEventViaApi({
      name: "Jazz Painel Base",
      capacity: 4,
      priceCents: 10000,
      publish: true,
    });

    const expected: EventPanelMetrics = {
      confirmed: 0,
      pending: 0,
      checkIns: 0,
      availableSeats: 4,
      revenueCents: 0,
      revenueFormatted: "R$ 0,00",
      refunded: 0,
    };

    const json = await fetchPanelJson(eventId);
    expect(json.manageUrl).toBe(`/organizer/events/${eventId}`);
    expect(json.event.id).toBe(eventId);
    expect(json.event.availableSeats).toBe(4);
    expect(json.panel).toEqual(expected);

    const html = await fetchPanelHtml(eventId);
    assertPanelHtmlMatches(html, expected);
  });

  it("F7-CA02: reflete pending imediato, aprovação para confirmed (+receita) e recusa liberando vaga sem alterar receita nem estornados", async () => {
    const eventId = await createEventViaApi({
      name: "Show Fluxo Painel",
      capacity: 3,
      priceCents: 8000,
      publish: true,
    });

    // 3 compras simultâneas/sequenciais: 0003 (lento pending), 0002 (recusa), 0001 (aprova)
    for (const cardNumber of [
      "4000000000000003",
      "4000000000000002",
      "4000000000000001",
    ]) {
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
    }

    // Imediatamente: 3 pendentes, 0 vagas, R$ 0,00
    const immediate = await fetchPanelJson(eventId);
    expect(immediate.panel).toEqual({
      confirmed: 0,
      pending: 3,
      checkIns: 0,
      availableSeats: 0,
      revenueCents: 0,
      revenueFormatted: "R$ 0,00",
      refunded: 0,
    });

    // Aguarda cartões rápidos (35ms), mantendo o 0003 (2000ms) ainda pending
    await sleep(75);

    const afterFastExpected: EventPanelMetrics = {
      confirmed: 1,
      pending: 1,
      checkIns: 0,
      availableSeats: 1,
      revenueCents: 8000,
      revenueFormatted: "R$ 80,00",
      refunded: 0,
    };

    const afterFast = await fetchPanelJson(eventId);
    expect(afterFast.panel).toEqual(afterFastExpected);
    expect(afterFast.event.occupiedSeats).toBe(2);
    expect(afterFast.event.availableSeats).toBe(1);

    const html = await fetchPanelHtml(eventId);
    assertPanelHtmlMatches(html, afterFastExpected);
  });

  it("F7-CA01 + F7-CA02 + F7-CA03 + CF-07 + CF-08: consolida vitrine + API, usa snapshot de preço vigente, reflete edição de lotação e check-in sem reduzir Confirmados", async () => {
    const eventId = await createEventViaApi({
      name: "Workshop Preço Vigente",
      capacity: 2,
      priceCents: 10000,
      publish: true,
    });

    // Compra #1 pela vitrine (web) a R$ 100,00
    const webPurchase = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000001" },
    });
    expect(webPurchase.statusCode).toBe(202);
    const ticketWeb1Id = webPurchase.json().ticketId as string;

    // Compra #2 pelo canal API de parceiros (partner_api) a R$ 100,00
    const apiPurchase1 = await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "parceiro1@example.com",
        cardNumber: "4000000000000001",
      },
      gateway
    );
    expect(apiPurchase1.ticket.channel).toBe("partner_api");
    expect(apiPurchase1.ticket.priceCents).toBe(10000);

    await sleep(75);
    // Dispara resolução via carregamento do painel
    const beforeEdit = await fetchPanelJson(eventId);
    expect(beforeEdit.panel).toEqual({
      confirmed: 2,
      pending: 0,
      checkIns: 0,
      availableSeats: 0,
      revenueCents: 20000,
      revenueFormatted: "R$ 200,00",
      refunded: 0,
    });

    // Edita evento: preço -> R$ 150,00 (15000) e lotação -> 3 (CF-07)
    const editRes = await app.inject({
      method: "PATCH",
      url: `/organizer/events/${eventId}`,
      headers: {
        cookie: cookieOrgA,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Workshop Preço Vigente",
        startsAt: FUTURE_DATE_2,
        location: "Bar Central",
        capacity: 3,
        priceCents: 15000,
      },
    });
    expect(editRes.statusCode).toBe(200);

    // Após editar: vagas sobe para 1 e receita permanece R$ 200,00 (não recalcula retroativamente)
    const afterEdit = await fetchPanelJson(eventId);
    expect(afterEdit.panel).toEqual({
      confirmed: 2,
      pending: 0,
      checkIns: 0,
      availableSeats: 1,
      revenueCents: 20000,
      revenueFormatted: "R$ 200,00",
      refunded: 0,
    });

    // Compra #3 ao novo preço vigente R$ 150,00 (partner_api)
    const apiPurchase2 = await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "parceiro2@example.com",
        cardNumber: "4000000000000001",
      },
      gateway
    );
    expect(apiPurchase2.ticket.priceCents).toBe(15000);

    await sleep(75);

    const afterThirdExpected: EventPanelMetrics = {
      confirmed: 3,
      pending: 0,
      checkIns: 0,
      availableSeats: 0,
      revenueCents: 35000, // 10000 + 10000 + 15000 (NÃO 45000 nem 30000)
      revenueFormatted: "R$ 350,00",
      refunded: 0,
    };

    const afterThird = await fetchPanelJson(eventId);
    expect(afterThird.panel).toEqual(afterThirdExpected);
    assertPanelHtmlMatches(await fetchPanelHtml(eventId), afterThirdExpected);

    // Check-in de 1 ingresso confirmado: incrementa Check-ins sem reduzir Confirmados nem alterar Receita
    const checked = await markTicketCheckedIn(ticketWeb1Id, eventId);
    expect(checked?.checkedIn).toBe(true);
    expect(checked?.status).toBe("confirmed");

    const afterCheckInExpected: EventPanelMetrics = {
      confirmed: 3,
      pending: 0,
      checkIns: 1,
      availableSeats: 0,
      revenueCents: 35000,
      revenueFormatted: "R$ 350,00",
      refunded: 0,
    };

    const afterCheckIn = await fetchPanelJson(eventId);
    expect(afterCheckIn.panel).toEqual(afterCheckInExpected);
    assertPanelHtmlMatches(await fetchPanelHtml(eventId), afterCheckInExpected);

    // Re-render de erro HTML (422) preserva os números reais do painel
    const invalidEditHtml = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/edit`,
      headers: {
        cookie: cookieOrgA,
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: new URLSearchParams({
        name: "Workshop Preço Vigente",
        startsAt: "2027-06-15T19:00",
        location: "Bar Central",
        capacity: "1", // menor que 3 ocupadas -> 422
        price: "150,00",
      }).toString(),
    });
    expect(invalidEditHtml.statusCode).toBe(422);
    assertPanelHtmlMatches(invalidEditHtml.body, afterCheckInExpected);

    // R13 / CF-11: isolamento total de acesso ao painel (Org B, Participante, Visitante)
    const orgBHtml = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: { cookie: cookieOrgB },
    });
    expect(orgBHtml.statusCode).toBe(403);
    expect(orgBHtml.body).not.toContain("350,00");
    expect(orgBHtml.body).not.toContain(`id="event-panel"`);

    const orgBJson = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: { cookie: cookieOrgB, accept: "application/json" },
    });
    expect(orgBJson.statusCode).toBe(403);
    expect(orgBJson.body).not.toContain("35000");

    const partHtml = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: { cookie: cookiePart },
    });
    expect(partHtml.statusCode).toBe(403);
    expect(partHtml.body).not.toContain("350,00");
    expect(partHtml.body).not.toContain(`id="event-panel"`);

    const partJson = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: { cookie: cookiePart, accept: "application/json" },
    });
    expect(partJson.statusCode).toBe(403);

    const visitorHtml = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
    });
    expect(visitorHtml.statusCode).toBe(401);
    expect(visitorHtml.body).not.toContain("350,00");
    expect(visitorHtml.body).not.toContain(`id="event-panel"`);

    const visitorJson = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: { accept: "application/json" },
    });
    expect(visitorJson.statusCode).toBe(401);
    expect(visitorJson.body).not.toContain("35000");
  });

  it("F7-CA04 + CF-07 + CF-14: evento cancelado exibe Confirmados 0, Pendentes 0, Check-ins 0, Vagas disponíveis 0, Receita R$ 0,00 e Estornados 1", async () => {
    const eventId = await createEventViaApi({
      name: "Show Cancelado Painel",
      capacity: 5,
      priceCents: 5000,
      publish: true,
    });

    // 1 confirmado (0001), 1 pendente lento (0003), 1 recusado (0002)
    const confRes = await app.inject({
      method: "POST",
      url: `/events/${eventId}/purchase`,
      headers: {
        cookie: cookiePart,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { cardNumber: "4000000000000001" },
    });
    expect(confRes.statusCode).toBe(202);
    const confirmedTicketId = confRes.json().ticketId as string;

    for (const cardNumber of ["4000000000000003", "4000000000000002"]) {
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
    }

    await sleep(75);
    await gateway.resolveDueCharges();

    // Marca check-in no ingresso confirmado antes do cancelamento
    const checked = await markTicketCheckedIn(confirmedTicketId, eventId);
    expect(checked?.checkedIn).toBe(true);

    const beforeCancel = await fetchPanelJson(eventId);
    expect(beforeCancel.panel).toEqual({
      confirmed: 1,
      pending: 1,
      checkIns: 1,
      availableSeats: 3,
      revenueCents: 5000,
      revenueFormatted: "R$ 50,00",
      refunded: 0,
    });

    // Cancela o evento + transiciona ingressos (confirmed -> refunded, pending -> cancelled)
    await db.withTransaction(async (client) => {
      await cancelEvent(eventId, "acc_orga", client);
      const result = await cancelEventTickets(eventId, client);
      expect(result).toEqual({ cancelledCount: 1, refundedCount: 1 });
    });

    const afterCancelExpected: EventPanelMetrics = {
      confirmed: 0,
      pending: 0,
      checkIns: 0,
      availableSeats: 0,
      revenueCents: 0,
      revenueFormatted: "R$ 0,00",
      refunded: 1,
    };

    const afterCancel = await fetchPanelJson(eventId);
    expect(afterCancel.panel).toEqual(afterCancelExpected);
    expect(afterCancel.event.availableSeats).toBe(0);
    expect(afterCancel.event.occupiedSeats).toBe(0);

    assertPanelHtmlMatches(await fetchPanelHtml(eventId), afterCancelExpected);
  });

  it("F7-CA03 + F7-CA04: em evento ativo com todos os status coexistindo, Receita soma apenas confirmed pelos preços vigentes e NUNCA soma refunded, pending, declined ou cancelled", async () => {
    const eventId = await createEventViaApi({
      name: "Prova Receita Sem Estorno",
      capacity: 6,
      priceCents: 10000,
      publish: true,
    });

    // 2 compras a R$ 100,00 (uma permanecerá confirmed, outra será marcada refunded)
    const c1 = await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "c1@example.com",
        cardNumber: "4000000000000001",
      },
      gateway
    );
    const toRefund = await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "estorno@example.com",
        cardNumber: "4000000000000001",
      },
      gateway
    );

    // Altera preço do evento para R$ 150,00 (15000)
    const editRes = await app.inject({
      method: "PATCH",
      url: `/organizer/events/${eventId}`,
      headers: {
        cookie: cookieOrgA,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Prova Receita Sem Estorno",
        startsAt: FUTURE_DATE_2,
        location: "Bar Central",
        capacity: 6,
        priceCents: 15000,
      },
    });
    expect(editRes.statusCode).toBe(200);

    // 1 compra confirmada (R$ 150), 1 pendente (0003), 1 recusada (0002), 1 cancelada (via status)
    const c2 = await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "c2@example.com",
        cardNumber: "4000000000000001",
      },
      gateway
    );
    await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "pend@example.com",
        cardNumber: "4000000000000003",
      },
      gateway
    );
    await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "decl@example.com",
        cardNumber: "4000000000000002",
      },
      gateway
    );
    const toCancel = await purchaseTicket(
      {
        channel: "partner_api",
        eventId,
        buyerEmail: "canc@example.com",
        cardNumber: "4000000000000003",
      },
      gateway
    );

    expect(c1.ticket.priceCents).toBe(10000);
    expect(c2.ticket.priceCents).toBe(15000);

    await sleep(75);
    await gateway.resolveDueCharges();

    // Marca um ingresso confirmado como refunded e um pendente como cancelled no mesmo evento ativo
    await db.query(
      "UPDATE tickets SET status = $2, updated_at = NOW() WHERE id = $1",
      [toRefund.ticket.id, "refunded"]
    );
    await db.query(
      "UPDATE tickets SET status = $2, updated_at = NOW() WHERE id = $1",
      [toCancel.ticket.id, "cancelled"]
    );

    const expected: EventPanelMetrics = {
      confirmed: 2, // c1 (10000) + c2 (15000)
      pending: 1, // apenas pend@example.com
      checkIns: 0,
      availableSeats: 3, // 6 - (2 + 1)
      revenueCents: 25000, // 10000 + 15000 — NÃO soma refunded (10000), pending (15000), declined (15000) nem cancelled (15000)
      revenueFormatted: "R$ 250,00",
      refunded: 1, // apenas toRefund (cancelled e declined não entram)
    };

    const result = await fetchPanelJson(eventId);
    expect(result.panel).toEqual(expected);
    assertPanelHtmlMatches(await fetchPanelHtml(eventId), expected);
  });
});
