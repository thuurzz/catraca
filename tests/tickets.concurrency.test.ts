import { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import * as db from "../src/db/pool";
import {
  createSimulatedPaymentGateway,
  PaymentGateway,
} from "../src/services/gateway";
import {
  getEventSeatAvailability,
  listTicketsByEventId,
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("F3 — Prova de Concorrência R07 (F3-CA06): 30 compras simultâneas x 5 vagas", () => {
  let app: FastifyInstance;
  let gateway: PaymentGateway;
  let useRealDb = false;

  const createdEventIds: string[] = [];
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

  async function createPublishedEvent(
    name: string,
    capacity: number
  ): Promise<string> {
    const createRes = await app.inject({
      method: "POST",
      url: "/organizer/events",
      headers: {
        cookie: cookieOrgA,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name,
        startsAt: FUTURE_DATE,
        location: "Arena R07",
        capacity,
        priceCents: 1000,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const eventId = createRes.json().event.id as string;
    createdEventIds.push(eventId);

    const pubRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/publish`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(pubRes.statusCode).toBe(200);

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
        fastMinMs: 80,
        fastMaxMs: 80,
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

  it("30 compras HTTP simultâneas em evento de lotação 5 (2 rodadas independentes) -> exatamente 5 aceitas (202) e 25 sold_out (409)", async () => {
    for (const round of [1, 2]) {
      const eventId = await createPublishedEvent(
        `Concorrência R07 HTTP Rodada ${round}`,
        5
      );

      const responses = await Promise.all(
        Array.from({ length: 30 }, () =>
          app.inject({
            method: "POST",
            url: `/events/${eventId}/purchase`,
            headers: {
              cookie: cookiePart,
              "content-type": "application/json",
              accept: "application/json",
            },
            payload: { cardNumber: "4000000000000001" },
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
        expect(r.json().status).toBe("pending");
      }
      for (const r of soldOut) {
        expect(r.json().error).toBe("sold_out");
      }

      const dbEvent = await db.query<{
        capacity: number;
        occupied_seats: number;
      }>("SELECT capacity, occupied_seats FROM events WHERE id = $1", [eventId]);
      expect(Number(dbEvent.rows[0].capacity)).toBe(5);
      expect(Number(dbEvent.rows[0].occupied_seats)).toBe(5);
      expect(Number(dbEvent.rows[0].occupied_seats)).toBeLessThanOrEqual(
        Number(dbEvent.rows[0].capacity)
      );

      const tickets = await listTicketsByEventId(eventId);
      expect(tickets).toHaveLength(5);
      expect(new Set(tickets.map((t) => t.code)).size).toBe(5);
      expect(
        tickets.every(
          (t) => t.status === "pending" || t.status === "confirmed"
        )
      ).toBe(true);

      const seatSummary = await getEventSeatAvailability(eventId);
      expect(seatSummary?.capacity).toBe(5);
      expect(seatSummary?.occupiedSeats).toBe(5);
      expect(seatSummary?.availableSeats).toBe(0);

      // Após confirmação no gateway, exatamente 5 confirmados e occupied_seats permanece 5
      await sleep(110);
      await gateway.resolveDueCharges();
      const ticketsAfter = await listTicketsByEventId(eventId);
      expect(ticketsAfter.filter((t) => t.status === "confirmed")).toHaveLength(
        5
      );
      expect((await getEventSeatAvailability(eventId))?.occupiedSeats).toBe(5);
    }
  });

  it("30 chamadas simultâneas a purchaseTicket (canal partner_api, lotação 5) -> exatamente 5 aceitas e 25 sold_out", async () => {
    const eventId = await createPublishedEvent(
      "Concorrência R07 Partner API Rodada 3",
      5
    );

    const settled = await Promise.allSettled(
      Array.from({ length: 30 }, (_, idx) =>
        purchaseTicket(
          {
            channel: "partner_api",
            eventId,
            buyerEmail: `buyer${idx}@partner.test`,
            cardNumber: "4000000000000001",
          },
          gateway
        )
      )
    );

    const accepted = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter((r) => r.status === "rejected");

    expect(accepted).toHaveLength(5);
    expect(rejected).toHaveLength(25);

    for (const r of rejected) {
      expect(r.reason).toBeInstanceOf(PurchaseDomainError);
      expect((r.reason as PurchaseDomainError).code).toBe("sold_out");
      expect((r.reason as PurchaseDomainError).statusCode).toBe(409);
    }

    const dbEvent = await db.query<{
      capacity: number;
      occupied_seats: number;
    }>("SELECT capacity, occupied_seats FROM events WHERE id = $1", [eventId]);
    expect(Number(dbEvent.rows[0].occupied_seats)).toBe(5);
    expect(Number(dbEvent.rows[0].capacity)).toBe(5);

    const tickets = await listTicketsByEventId(eventId);
    expect(tickets).toHaveLength(5);
    expect(new Set(tickets.map((t) => t.code)).size).toBe(5);
    expect(tickets.every((t) => t.participantId === null)).toBe(true);
    expect(tickets.every((t) => t.channel === "partner_api")).toBe(true);
  });
});
