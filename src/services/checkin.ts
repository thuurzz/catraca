import * as db from "../db/pool";
import { EventRecord, getOrganizerEventById } from "./events";
import {
  findTicketByCodeWithEvent,
  markTicketCheckedIn,
  TicketRecord,
  TicketStatus,
  TicketWithEventContext,
} from "./tickets";

export type CheckInOutcome =
  | "invalid_ticket"
  | "event_cancelled"
  | "ticket_not_confirmed"
  | "already_checked_in"
  | "allowed";

export const CHECKIN_MESSAGES: Record<CheckInOutcome, string> = {
  invalid_ticket: "Ingresso inválido para este evento",
  event_cancelled: "Evento cancelado",
  ticket_not_confirmed: "Ingresso não confirmado",
  already_checked_in: "Ingresso já utilizado",
  allowed: "Entrada liberada",
};

export interface CheckInTicketSummary {
  ticketId: string;
  code: string;
  eventId: string;
  status: TicketStatus;
  checkedIn: boolean;
}

export interface CheckInResult {
  allowed: boolean;
  outcome: CheckInOutcome;
  message: string;
  code: string;
  event: EventRecord;
  ticket: CheckInTicketSummary | null;
}

export interface PerformCheckInInput {
  eventId: string;
  organizerId: string;
  code: unknown;
}

export function normalizeCheckInCode(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Avalia elegibilidade de check-in seguindo estritamente a ordem 1 → 2 → 3 → 4 → 5 de R10.
 * A primeira condição verdadeira vence.
 */
export function evaluateCheckInEligibility(
  eventId: string,
  ticket: Pick<
    TicketWithEventContext,
    "eventId" | "eventCancelled" | "status" | "checkedIn"
  > | null
): CheckInOutcome {
  // 1. Código não existe ou pertence a outro evento
  if (!ticket || ticket.eventId !== eventId) {
    return "invalid_ticket";
  }

  // 2. Evento está cancelado
  if (ticket.eventCancelled) {
    return "event_cancelled";
  }

  // 3. Ingresso não está confirmado (pending, declined, cancelled, refunded)
  if (ticket.status !== "confirmed") {
    return "ticket_not_confirmed";
  }

  // 4. Ingresso já passou pelo check-in
  if (ticket.checkedIn) {
    return "already_checked_in";
  }

  // 5. Elegível para liberar entrada
  return "allowed";
}

function toCheckInTicketSummary(
  ticket: Pick<TicketRecord, "id" | "code" | "eventId" | "status" | "checkedIn">
): CheckInTicketSummary {
  return {
    ticketId: ticket.id,
    code: ticket.code,
    eventId: ticket.eventId,
    status: ticket.status,
    checkedIn: ticket.checkedIn,
  };
}

export async function performCheckIn(
  input: PerformCheckInInput
): Promise<CheckInResult> {
  return db.withTransaction(async (client) => {
    // 1. Verifica existência e propriedade do evento (F1 + R13) antes de consultar ingressos
    const event = await getOrganizerEventById(
      input.eventId,
      input.organizerId,
      client
    );

    // 2. Normalização da entrada do código
    const normalizedCode = normalizeCheckInCode(input.code);
    if (normalizedCode === "") {
      return {
        allowed: false,
        outcome: "invalid_ticket",
        message: CHECKIN_MESSAGES.invalid_ticket,
        code: "",
        event,
        ticket: null,
      };
    }

    // 3. Consulta do ingresso com contexto do evento via F3 (D3)
    const ticket = await findTicketByCodeWithEvent(normalizedCode, client);

    // 4. Avaliação determinística na ordem exata 1 → 2 → 3 → 4 → 5 (R10)
    const outcome = evaluateCheckInEligibility(event.id, ticket);

    if (outcome === "invalid_ticket" || !ticket) {
      return {
        allowed: false,
        outcome: "invalid_ticket",
        message: CHECKIN_MESSAGES.invalid_ticket,
        code: normalizedCode,
        event,
        ticket: null,
      };
    }

    if (outcome !== "allowed") {
      return {
        allowed: false,
        outcome,
        message: CHECKIN_MESSAGES[outcome],
        code: ticket.code,
        event,
        ticket: toCheckInTicketSummary(ticket),
      };
    }

    // 5. Efetivação atômica via F3 (D3): marca checked_in = TRUE mantendo status = 'confirmed'
    const updated = await markTicketCheckedIn(ticket.id, event.id, client);
    if (updated !== null) {
      return {
        allowed: true,
        outcome: "allowed",
        message: CHECKIN_MESSAGES.allowed,
        code: updated.code,
        event,
        ticket: toCheckInTicketSummary(updated),
      };
    }

    // Caminho de corrida concorrente: reconsulta estado comitado e reavalia regras 1 → 4
    const latestEvent = await getOrganizerEventById(
      input.eventId,
      input.organizerId,
      client
    );
    const latest = await findTicketByCodeWithEvent(normalizedCode, client);
    const latestOutcome = evaluateCheckInEligibility(latestEvent.id, latest);

    if (latestOutcome === "invalid_ticket" || !latest) {
      return {
        allowed: false,
        outcome: "invalid_ticket",
        message: CHECKIN_MESSAGES.invalid_ticket,
        code: normalizedCode,
        event: latestEvent,
        ticket: null,
      };
    }

    const resolvedOutcome: Exclude<CheckInOutcome, "allowed"> =
      latestOutcome === "allowed" ? "already_checked_in" : latestOutcome;

    return {
      allowed: false,
      outcome: resolvedOutcome,
      message: CHECKIN_MESSAGES[resolvedOutcome],
      code: latest.code,
      event: latestEvent,
      ticket: toCheckInTicketSummary(latest),
    };
  });
}
