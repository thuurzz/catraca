import { describe, expect, it } from "vitest";
import type { EventRecord } from "../src/services/events";
import { buildEventPanel, EventPanelMetrics } from "../src/services/panel";
import type { EventTicketStats } from "../src/services/tickets";
import { renderEventManagePage } from "../src/views/events";
import { renderEventPanelSection } from "../src/views/panel";

const EMPTY_STATS: EventTicketStats = {
  confirmedCount: 0,
  pendingCount: 0,
  checkedInCount: 0,
  declinedCount: 0,
  cancelledCount: 0,
  refundedCount: 0,
  revenueCents: 0,
};

describe("F7 — Testes unitários do Painel (buildEventPanel e renderEventPanelSection)", () => {
  it("retorna todos os contadores zerados, availableSeats = capacity e R$ 0,00 para eventos draft e published sem ingressos", () => {
    const draftPanel = buildEventPanel(
      { status: "draft", capacity: 12 },
      EMPTY_STATS
    );
    expect(draftPanel).toEqual({
      confirmed: 0,
      pending: 0,
      checkIns: 0,
      availableSeats: 12,
      revenueCents: 0,
      revenueFormatted: "R$ 0,00",
      refunded: 0,
    });

    const publishedPanel = buildEventPanel(
      { status: "published", capacity: 4 },
      EMPTY_STATS
    );
    expect(publishedPanel).toEqual({
      confirmed: 0,
      pending: 0,
      checkIns: 0,
      availableSeats: 4,
      revenueCents: 0,
      revenueFormatted: "R$ 0,00",
      refunded: 0,
    });
  });

  it("calcula os 6 indicadores corretamente com status mistos sem subtrair declined/cancelled/refunded das vagas", () => {
    const stats: EventTicketStats = {
      confirmedCount: 3,
      pendingCount: 2,
      checkedInCount: 1,
      declinedCount: 4,
      cancelledCount: 2,
      refundedCount: 5,
      revenueCents: 35000, // apenas os 3 confirmados (ex.: 2x 10000 + 1x 15000)
    };

    const panel = buildEventPanel({ status: "published", capacity: 10 }, stats);

    expect(panel).toEqual({
      confirmed: 3,
      pending: 2,
      checkIns: 1,
      availableSeats: 5, // 10 - (3 + 2); declined/cancelled/refunded não ocupam vaga
      revenueCents: 35000,
      revenueFormatted: "R$ 350,00",
      refunded: 5,
    });
  });

  it("mantém Confirmados inalterado quando todos os confirmados já fizeram check-in", () => {
    const stats: EventTicketStats = {
      confirmedCount: 4,
      pendingCount: 0,
      checkedInCount: 4,
      declinedCount: 1,
      cancelledCount: 0,
      refundedCount: 0,
      revenueCents: 40000,
    };

    const panel = buildEventPanel({ status: "published", capacity: 4 }, stats);

    expect(panel.confirmed).toBe(4);
    expect(panel.checkIns).toBe(4);
    expect(panel.availableSeats).toBe(0);
    expect(panel.revenueCents).toBe(40000);
    expect(panel.revenueFormatted).toBe("R$ 400,00");
  });

  it("zera availableSeats em evento cancelled mesmo com capacity > 0 e sem ingressos ocupados", () => {
    const stats: EventTicketStats = {
      confirmedCount: 0,
      pendingCount: 0,
      checkedInCount: 0,
      declinedCount: 1,
      cancelledCount: 1,
      refundedCount: 2,
      revenueCents: 0,
    };

    const panel = buildEventPanel({ status: "cancelled", capacity: 20 }, stats);

    expect(panel).toEqual({
      confirmed: 0,
      pending: 0,
      checkIns: 0,
      availableSeats: 0,
      revenueCents: 0,
      revenueFormatted: "R$ 0,00",
      refunded: 2,
    });
  });

  it("formata revenueFormatted corretamente em reais para diferentes faixas de centavos", () => {
    const cases: Array<[number, string]> = [
      [0, "R$ 0,00"],
      [10000, "R$ 100,00"],
      [35000, "R$ 350,00"],
      [123456, "R$ 1.234,56"],
    ];

    for (const [cents, expected] of cases) {
      const panel = buildEventPanel(
        { status: "published", capacity: 10 },
        { ...EMPTY_STATS, confirmedCount: cents > 0 ? 1 : 0, revenueCents: cents }
      );
      expect(panel.revenueCents).toBe(cents);
      expect(panel.revenueFormatted).toBe(expected);
    }
  });

  it("renderEventPanelSection renderiza os 6 rótulos literais, atributos data-metric/data-value e escapa HTML", () => {
    const metrics: EventPanelMetrics = {
      confirmed: 3,
      pending: 1,
      checkIns: 2,
      availableSeats: 4,
      revenueCents: 35000,
      revenueFormatted: "R$ 350,00",
      refunded: 1,
    };

    const html = renderEventPanelSection(metrics);

    expect(html).toContain(`id="event-panel"`);
    expect(html).toContain("Painel do evento");
    expect(html).toContain(`data-metric="confirmed" data-value="3"`);
    expect(html).toContain("<dt>Confirmados</dt>");
    expect(html).toContain(`data-metric="pending" data-value="1"`);
    expect(html).toContain("<dt>Pendentes</dt>");
    expect(html).toContain(`data-metric="checkins" data-value="2"`);
    expect(html).toContain("<dt>Check-ins</dt>");
    expect(html).toContain(`data-metric="available-seats" data-value="4"`);
    expect(html).toContain("<dt>Vagas disponíveis</dt>");
    expect(html).toContain(`data-metric="revenue" data-value="35000"`);
    expect(html).toContain("<dt>Receita</dt>");
    expect(html).toContain("<dd>R$ 350,00</dd>");
    expect(html).toContain(`data-metric="refunded" data-value="1"`);
    expect(html).toContain("<dt>Estornados</dt>");

    const xssHtml = renderEventPanelSection({
      ...metrics,
      revenueFormatted: `<script>alert("xss")</script>`,
    });
    expect(xssHtml).toContain(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"
    );
    expect(xssHtml).not.toContain(`<script>alert("xss")</script>`);
  });

  it("renderEventManagePage mantém retrocompatibilidade quando chamada sem options.panel", () => {
    const event: EventRecord = {
      id: "evt_fallback1234",
      organizerId: "acc_orga",
      name: "Evento Legado",
      startsAt: "2027-01-16T00:00:00.000Z",
      location: "Bar Central",
      capacity: 10,
      priceCents: 5000,
      status: "published",
      occupiedSeats: 2,
      availableSeats: 8,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };

    const html = renderEventManagePage(event);
    expect(html).toContain(`id="event-panel"`);
    expect(html).toContain("Confirmados");
    expect(html).toContain("Pendentes");
    expect(html).toContain("Check-ins");
    expect(html).toContain("Vagas disponíveis");
    expect(html).toContain("Receita");
    expect(html).toContain("Estornados");
    expect(html).toContain(`data-metric="available-seats" data-value="8"`);
    expect(html).toContain("R$ 0,00");
  });
});
