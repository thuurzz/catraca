import { describe, expect, it } from "vitest";
import type { EventRecord } from "../src/services/events";
import {
  computeSeatSummary,
  generateTicketCode,
  generateTicketId,
  PurchaseDomainError,
  TICKET_CODE_ALPHABET,
  TICKET_CODE_LENGTH,
  TICKET_STATUS_LABELS,
  TicketStatus,
  TicketWithEventContext,
} from "../src/services/tickets";
import { renderPublicShowcase } from "../src/views/events";
import { renderMyTicketsPage } from "../src/views/tickets";

const FUTURE_DATE = "2027-06-15T22:00:00.000Z";

const PARTICIPANT_AUTH = {
  role: "participant" as const,
  user: {
    id: "acc_part",
    name: "Participante Seed",
    email: "part@catraca.test",
    role: "participant" as const,
  },
  sessionToken: "tok_test",
};

const VISITOR_AUTH = {
  role: "visitor" as const,
  user: null,
  sessionToken: null,
};

describe("F3 — Regras puras de domínio: vagas (R05), código único (R09) e erros", () => {
  it("computeSeatSummary calcula vagas ocupadas (pending + confirmed) e disponíveis, retornando 0 para evento cancelado", () => {
    expect(
      computeSeatSummary({
        status: "published",
        capacity: 10,
        pendingCount: 2,
        confirmedCount: 3,
      })
    ).toEqual({
      capacity: 10,
      occupiedSeats: 5,
      availableSeats: 5,
      pendingCount: 2,
      confirmedCount: 3,
    });

    expect(
      computeSeatSummary({
        status: "published",
        capacity: 5,
        pendingCount: 3,
        confirmedCount: 2,
      })
    ).toEqual({
      capacity: 5,
      occupiedSeats: 5,
      availableSeats: 0,
      pendingCount: 3,
      confirmedCount: 2,
    });

    expect(
      computeSeatSummary({
        status: "cancelled",
        capacity: 10,
        pendingCount: 0,
        confirmedCount: 0,
      })
    ).toEqual({
      capacity: 10,
      occupiedSeats: 0,
      availableSeats: 0,
      pendingCount: 0,
      confirmedCount: 0,
    });

    expect(
      computeSeatSummary({
        status: "draft",
        capacity: 4,
        pendingCount: 0,
        confirmedCount: 0,
      })
    ).toEqual({
      capacity: 4,
      occupiedSeats: 0,
      availableSeats: 4,
      pendingCount: 0,
      confirmedCount: 0,
    });
  });

  it("generateTicketId e generateTicketCode produzem identificadores válidos, sem caracteres ambíguos e distintos", () => {
    const id = generateTicketId();
    expect(id).toMatch(/^tkt_[0-9a-f]{12}$/);

    const allowed = new Set(TICKET_CODE_ALPHABET.split(""));
    expect(TICKET_CODE_ALPHABET.length).toBe(32);
    for (const ambiguous of ["0", "O", "1", "I"]) {
      expect(allowed.has(ambiguous)).toBe(false);
    }

    const sampleSize = 5000;
    const generated = new Set<string>();
    for (let i = 0; i < sampleSize; i += 1) {
      const code = generateTicketCode();
      expect(code).toHaveLength(TICKET_CODE_LENGTH);
      for (const ch of code) {
        expect(allowed.has(ch)).toBe(true);
      }
      generated.add(code);
    }
    expect(generated.size).toBe(sampleSize);
  });

  it("TICKET_STATUS_LABELS mapeia exatamente os 5 rótulos canônicos em português", () => {
    expect(TICKET_STATUS_LABELS).toEqual({
      pending: "pendente",
      confirmed: "confirmado",
      declined: "recusado",
      cancelled: "cancelado",
      refunded: "estornado",
    });
  });

  it("PurchaseDomainError preserva code, statusCode, reason e message", () => {
    const invalidCard = new PurchaseDomainError(
      "invalid_request",
      422,
      "Cartão inválido",
      "invalid_card_number"
    );
    expect(invalidCard).toBeInstanceOf(Error);
    expect(invalidCard.name).toBe("PurchaseDomainError");
    expect(invalidCard.code).toBe("invalid_request");
    expect(invalidCard.statusCode).toBe(422);
    expect(invalidCard.reason).toBe("invalid_card_number");

    const soldOut = new PurchaseDomainError(
      "sold_out",
      409,
      "Ingressos esgotados"
    );
    expect(soldOut.code).toBe("sold_out");
    expect(soldOut.statusCode).toBe(409);
    expect(soldOut.message).toBe("Ingressos esgotados");
    expect(soldOut.reason).toBeUndefined();
  });
});

describe("F3 — Views SSR: Meus ingressos (R09) e Vitrine com compra / Ingressos esgotados (R07)", () => {
  it("renderMyTicketsPage exibe os 5 status pt-BR, código único e escapa XSS", () => {
    const emptyHtml = renderMyTicketsPage([], PARTICIPANT_AUTH);
    expect(emptyHtml).toContain("Meus ingressos");
    expect(emptyHtml).toContain("Você ainda não comprou nenhum ingresso.");
    expect(emptyHtml).toContain('href="/"');

    const statuses: TicketStatus[] = [
      "pending",
      "confirmed",
      "declined",
      "cancelled",
      "refunded",
    ];
    const tickets: TicketWithEventContext[] = statuses.map((status, idx) => ({
      id: `tkt_00000000000${idx}`,
      ticketId: `tkt_00000000000${idx}`,
      eventId: `evt_00000000000${idx}`,
      participantId: "acc_part",
      buyerEmail: null,
      code: `CODE234${idx}`,
      status,
      priceCents: 10000 + idx * 500,
      checkedIn: false,
      channel: "web",
      decideAt: FUTURE_DATE,
      resolvedAt: null,
      createdAt: FUTURE_DATE,
      updatedAt: FUTURE_DATE,
      eventName:
        idx === 0 ? `Show <script>alert("xss")</script>` : `Evento ${idx}`,
      eventStartsAt: FUTURE_DATE,
      eventLocation: "Bar Central",
      eventStatus: status === "cancelled" || status === "refunded" ? "cancelled" : "published",
      eventCancelled: status === "cancelled" || status === "refunded",
    }));

    const html = renderMyTicketsPage(tickets, PARTICIPANT_AUTH);
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;");
    expect(html).not.toContain('<script>alert("xss")</script>');

    for (const status of statuses) {
      expect(html).toContain(TICKET_STATUS_LABELS[status]);
    }
    for (const ticket of tickets) {
      expect(html).toContain(`>${ticket.code}</code>`);
    }
  });

  it("renderPublicShowcase exibe formulário de compra para participante com vaga e literalmente 'Ingressos esgotados' sem vaga", () => {
    const availableEvent: EventRecord = {
      id: "evt_avail000001",
      organizerId: "acc_orga",
      name: "Show Com Vagas",
      startsAt: FUTURE_DATE,
      location: "Bar Central",
      capacity: 5,
      priceCents: 10000,
      status: "published",
      occupiedSeats: 2,
      availableSeats: 3,
      createdAt: FUTURE_DATE,
      updatedAt: FUTURE_DATE,
    };

    const soldOutEvent: EventRecord = {
      id: "evt_sold0000002",
      organizerId: "acc_orga",
      name: "Show Esgotado",
      startsAt: FUTURE_DATE,
      location: "Sala Pequena",
      capacity: 2,
      priceCents: 8000,
      status: "published",
      occupiedSeats: 2,
      availableSeats: 0,
      createdAt: FUTURE_DATE,
      updatedAt: FUTURE_DATE,
    };

    const participantHtml = renderPublicShowcase(
      [availableEvent, soldOutEvent],
      PARTICIPANT_AUTH
    );
    expect(participantHtml).toContain('action="/events/evt_avail000001/purchase"');
    expect(participantHtml).toContain('name="cardNumber"');
    expect(participantHtml).toContain("Comprar ingresso");
    expect(participantHtml).toContain("Ingressos esgotados");
    expect(participantHtml).not.toContain("/events/evt_sold0000002/purchase");

    const visitorHtml = renderPublicShowcase(
      [availableEvent, soldOutEvent],
      VISITOR_AUTH
    );
    expect(visitorHtml).not.toContain("/events/evt_avail000001/purchase");
    expect(visitorHtml).toContain('href="/login"');
    expect(visitorHtml).toContain('href="/register"');
    expect(visitorHtml).toContain("Ingressos esgotados");
  });
});
