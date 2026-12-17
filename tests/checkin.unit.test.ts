import { describe, expect, it } from "vitest";
import {
  CHECKIN_MESSAGES,
  CheckInOutcome,
  evaluateCheckInEligibility,
  normalizeCheckInCode,
} from "../src/services/checkin";
import type { EventRecord } from "../src/services/events";
import type { TicketStatus } from "../src/services/tickets";
import { renderCheckInSection } from "../src/views/checkin";

function makeEvent(overrides: Partial<EventRecord> = {}): EventRecord {
  return {
    id: "evt_unit_01",
    organizerId: "acc_orga",
    name: "Show de Jazz",
    startsAt: "2027-06-15T21:00:00.000Z",
    location: "Bar Central",
    capacity: 10,
    priceCents: 5000,
    status: "published",
    occupiedSeats: 1,
    availableSeats: 9,
    createdAt: "2026-12-01T12:00:00.000Z",
    updatedAt: "2026-12-01T12:00:00.000Z",
    ...overrides,
  };
}

describe("F5 — Domínio puro de Check-in (R10, F5-CA01..F5-CA06)", () => {
  describe("CHECKIN_MESSAGES (mensagens literais exatas de R10)", () => {
    it("define exatamente as 5 mensagens literais especificadas no PRD", () => {
      const expected: Record<CheckInOutcome, string> = {
        invalid_ticket: "Ingresso inválido para este evento",
        event_cancelled: "Evento cancelado",
        ticket_not_confirmed: "Ingresso não confirmado",
        already_checked_in: "Ingresso já utilizado",
        allowed: "Entrada liberada",
      };

      expect(CHECKIN_MESSAGES).toEqual(expected);
    });
  });

  describe("normalizeCheckInCode", () => {
    it("remove espaços nas bordas e preserva código válido", () => {
      expect(normalizeCheckInCode("  K7Q2M9XA  ")).toBe("K7Q2M9XA");
      expect(normalizeCheckInCode("\tABC12345\n")).toBe("ABC12345");
    });

    it("retorna string vazia para entradas vazias ou não-string", () => {
      expect(normalizeCheckInCode("")).toBe("");
      expect(normalizeCheckInCode("   ")).toBe("");
      expect(normalizeCheckInCode(null)).toBe("");
      expect(normalizeCheckInCode(undefined)).toBe("");
      expect(normalizeCheckInCode(12345678)).toBe("");
      expect(normalizeCheckInCode({ code: "K7Q2M9XA" })).toBe("");
      expect(normalizeCheckInCode(["K7Q2M9XA"])).toBe("");
    });
  });

  describe("evaluateCheckInEligibility — matriz completa de precedência 1 → 2 → 3 → 4 → 5 (F5-CA06)", () => {
    const targetEventId = "evt_target";
    const otherEventId = "evt_other";

    it("Regra 1: código inexistente (ticket null) retorna invalid_ticket", () => {
      expect(evaluateCheckInEligibility(targetEventId, null)).toBe(
        "invalid_ticket"
      );
    });

    it("Regra 1 > Regra 2, 3, 4: ingresso de outro evento retorna invalid_ticket mesmo se evento cancelado, não confirmado ou já usado", () => {
      const statuses: TicketStatus[] = [
        "pending",
        "confirmed",
        "declined",
        "cancelled",
        "refunded",
      ];

      for (const status of statuses) {
        for (const eventCancelled of [false, true]) {
          for (const checkedIn of [false, true]) {
            expect(
              evaluateCheckInEligibility(targetEventId, {
                eventId: otherEventId,
                eventCancelled,
                status,
                checkedIn,
              })
            ).toBe("invalid_ticket");
          }
        }
      }
    });

    it("Regra 2 > Regra 3 e Regra 4: evento cancelado retorna event_cancelled para qualquer status e qualquer checkedIn", () => {
      const statuses: TicketStatus[] = [
        "pending",
        "confirmed",
        "declined",
        "cancelled",
        "refunded",
      ];

      for (const status of statuses) {
        for (const checkedIn of [false, true]) {
          expect(
            evaluateCheckInEligibility(targetEventId, {
              eventId: targetEventId,
              eventCancelled: true,
              status,
              checkedIn,
            })
          ).toBe("event_cancelled");
        }
      }
    });

    it("Regra 3 > Regra 4: em evento não cancelado, qualquer status != confirmed retorna ticket_not_confirmed mesmo se checkedIn=true", () => {
      const nonConfirmedStatuses: TicketStatus[] = [
        "pending",
        "declined",
        "cancelled",
        "refunded",
      ];

      for (const status of nonConfirmedStatuses) {
        for (const checkedIn of [false, true]) {
          expect(
            evaluateCheckInEligibility(targetEventId, {
              eventId: targetEventId,
              eventCancelled: false,
              status,
              checkedIn,
            })
          ).toBe("ticket_not_confirmed");
        }
      }
    });

    it("Regra 4 > Regra 5: em evento não cancelado, ingresso confirmed com checkedIn=true retorna already_checked_in", () => {
      expect(
        evaluateCheckInEligibility(targetEventId, {
          eventId: targetEventId,
          eventCancelled: false,
          status: "confirmed",
          checkedIn: true,
        })
      ).toBe("already_checked_in");
    });

    it("Regra 5: ingresso do evento, evento não cancelado, status=confirmed e checkedIn=false retorna allowed", () => {
      expect(
        evaluateCheckInEligibility(targetEventId, {
          eventId: targetEventId,
          eventCancelled: false,
          status: "confirmed",
          checkedIn: false,
        })
      ).toBe("allowed");
    });
  });

  describe("renderCheckInSection (SSR da seção #event-checkin)", () => {
    it("substitui o formulário por 'Evento cancelado' quando o evento está cancelado e não há feedback", () => {
      const html = renderCheckInSection(makeEvent({ status: "cancelled" }));

      expect(html).toContain('id="event-checkin"');
      expect(html).toContain("Evento cancelado");
      expect(html).toContain('data-checkin-message="Evento cancelado"');
      expect(html).not.toContain("<form");
      expect(html).not.toContain('name="code"');
    });

    it("exibe o banner de feedback sem formulário quando evento está cancelado e há feedback de POST", () => {
      const html = renderCheckInSection(makeEvent({ status: "cancelled" }), {
        outcome: "invalid_ticket",
        allowed: false,
        message: CHECKIN_MESSAGES.invalid_ticket,
        code: "ZZZZZZZZ",
      });

      expect(html).toContain('id="event-checkin"');
      expect(html).toContain('data-checkin-outcome="invalid_ticket"');
      expect(html).toContain("Ingresso inválido para este evento");
      expect(html).not.toContain("<form");
    });

    it("renderiza formulário de check-in em evento publicado sem feedback inicial", () => {
      const html = renderCheckInSection(makeEvent({ id: "evt_abc" }));

      expect(html).toContain('id="event-checkin"');
      expect(html).toContain(
        'form method="POST" action="/organizer/events/evt_abc/check-in"'
      );
      expect(html).toContain('name="code"');
      expect(html).not.toContain("data-checkin-outcome=");
    });

    it("exibe 'Entrada liberada' com role=status e limpa o campo code quando allowed=true", () => {
      const html = renderCheckInSection(makeEvent(), {
        outcome: "allowed",
        allowed: true,
        message: CHECKIN_MESSAGES.allowed,
        code: "K7Q2M9XA",
      });

      expect(html).toContain('role="status"');
      expect(html).toContain('data-checkin-outcome="allowed"');
      expect(html).toContain("Entrada liberada");
      expect(html).toContain('value=""');
      expect(html).not.toContain('value="K7Q2M9XA"');
    });

    it("exibe mensagem de negação com role=alert e preserva o código escapado no campo code quando allowed=false", () => {
      const html = renderCheckInSection(makeEvent(), {
        outcome: "invalid_ticket",
        allowed: false,
        message: CHECKIN_MESSAGES.invalid_ticket,
        code: '<script>"bad"</script>',
      });

      expect(html).toContain('role="alert"');
      expect(html).toContain('data-checkin-outcome="invalid_ticket"');
      expect(html).toContain("Ingresso inválido para este evento");
      expect(html).toContain(
        'value="&lt;script&gt;&quot;bad&quot;&lt;/script&gt;"'
      );
      expect(html).not.toContain("<script>");
    });
  });
});
