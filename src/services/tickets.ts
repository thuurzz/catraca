import crypto from "node:crypto";
import type { PoolClient, QueryResult, QueryResultRow } from "pg";
import * as db from "../db/pool";
import type { EventStatus } from "./events";
import type { PaymentDecisionEvent, PaymentGateway } from "./gateway";

export type TicketStatus =
  | "pending"
  | "confirmed"
  | "declined"
  | "cancelled"
  | "refunded";

export type TicketChannel = "web" | "partner_api";

export const TICKET_STATUS_LABELS: Record<TicketStatus, string> = {
  pending: "pendente",
  confirmed: "confirmado",
  declined: "recusado",
  cancelled: "cancelado",
  refunded: "estornado",
};

export const TICKET_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const TICKET_CODE_LENGTH = 8;

const BUYER_EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_CODE_INSERT_ATTEMPTS = 5;

export interface TicketRecord {
  id: string;
  ticketId: string;
  eventId: string;
  participantId: string | null;
  buyerEmail: string | null;
  code: string;
  status: TicketStatus;
  priceCents: number;
  checkedIn: boolean;
  channel: TicketChannel;
  decideAt: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TicketWithEventContext extends TicketRecord {
  eventName: string;
  eventStartsAt: string;
  eventLocation: string;
  eventStatus: EventStatus;
  eventCancelled: boolean;
}

export interface SeatSummaryInput {
  status: EventStatus;
  capacity: number;
  pendingCount: number;
  confirmedCount: number;
}

export interface SeatSummary {
  capacity: number;
  occupiedSeats: number;
  availableSeats: number;
  pendingCount: number;
  confirmedCount: number;
}

export interface EventTicketStats {
  confirmedCount: number;
  pendingCount: number;
  checkedInCount: number;
  declinedCount: number;
  cancelledCount: number;
  refundedCount: number;
  revenueCents: number;
}

export type PurchaseDomainErrorCode =
  | "invalid_request"
  | "event_not_available"
  | "sold_out";

export type PurchaseInvalidReason =
  | "invalid_card_number"
  | "invalid_buyer_email"
  | "invalid_participant"
  | "invalid_channel";

export class PurchaseDomainError extends Error {
  public readonly code: PurchaseDomainErrorCode;
  public readonly statusCode: number;
  public readonly reason?: PurchaseInvalidReason;

  constructor(
    code: PurchaseDomainErrorCode,
    statusCode: number,
    message: string,
    reason?: PurchaseInvalidReason
  ) {
    super(message);
    this.name = "PurchaseDomainError";
    this.code = code;
    this.statusCode = statusCode;
    this.reason = reason;
  }
}

export type PurchaseTicketInput =
  | {
      channel: "web";
      eventId: string;
      participantId: string;
      cardNumber: unknown;
    }
  | {
      channel: "partner_api";
      eventId: string;
      buyerEmail: unknown;
      cardNumber: unknown;
    };

export interface PurchaseTicketEventSnapshot {
  id: string;
  name: string;
  priceCents: number;
  capacity: number;
  occupiedSeats: number;
  availableSeats: number;
}

export interface PurchaseTicketResult {
  ticket: TicketRecord;
  event: PurchaseTicketEventSnapshot;
}

interface TicketDbRow extends QueryResultRow {
  id: string;
  event_id: string;
  participant_id: string | null;
  buyer_email: string | null;
  code: string;
  status: TicketStatus;
  price_cents: number;
  checked_in: boolean;
  channel: TicketChannel;
  decide_at: Date | string | null;
  resolved_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface TicketWithEventDbRow extends TicketDbRow {
  event_name: string;
  event_starts_at: Date | string;
  event_location: string;
  event_status: EventStatus;
}

interface ReservedEventDbRow extends QueryResultRow {
  id: string;
  name: string;
  price_cents: number;
  capacity: number;
  occupied_seats: number;
}

interface EventAvailabilityCheckRow extends QueryResultRow {
  id: string;
  status: EventStatus;
  capacity: number;
  occupied_seats: number;
}

interface SeatAvailabilityDbRow extends QueryResultRow {
  status: EventStatus;
  capacity: number;
  pending_count: number;
  confirmed_count: number;
}

interface EventTicketStatsDbRow extends QueryResultRow {
  confirmed_count: number;
  pending_count: number;
  checked_in_count: number;
  declined_count: number;
  cancelled_count: number;
  refunded_count: number;
  revenue_cents: string | number;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

function toNullableIsoString(value: Date | string | null): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return toIsoString(value);
}

function mapRowToTicketRecord(row: TicketDbRow): TicketRecord {
  return {
    id: row.id,
    ticketId: row.id,
    eventId: row.event_id,
    participantId: row.participant_id,
    buyerEmail: row.buyer_email,
    code: row.code,
    status: row.status,
    priceCents: Number(row.price_cents),
    checkedIn: Boolean(row.checked_in),
    channel: row.channel,
    decideAt: toNullableIsoString(row.decide_at),
    resolvedAt: toNullableIsoString(row.resolved_at),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapRowToTicketWithEvent(
  row: TicketWithEventDbRow
): TicketWithEventContext {
  const base = mapRowToTicketRecord(row);
  return {
    ...base,
    eventName: row.event_name,
    eventStartsAt: toIsoString(row.event_starts_at),
    eventLocation: row.event_location,
    eventStatus: row.event_status,
    eventCancelled: row.event_status === "cancelled",
  };
}

function runQuery<T extends QueryResultRow>(
  text: string,
  params: unknown[],
  client?: PoolClient
): Promise<QueryResult<T>> {
  return client ? client.query<T>(text, params) : db.query<T>(text, params);
}

function getPgErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isTicketCodeUniqueViolation(err: unknown): boolean {
  if (getPgErrorCode(err) !== "23505") {
    return false;
  }
  if (typeof err === "object" && err !== null) {
    const pgErr = err as { constraint?: unknown; message?: unknown };
    if (typeof pgErr.constraint === "string") {
      return pgErr.constraint === "tickets_code_key";
    }
    if (typeof pgErr.message === "string") {
      return pgErr.message.includes("tickets_code_key");
    }
  }
  return false;
}

export function generateTicketId(): string {
  return `tkt_${crypto.randomBytes(6).toString("hex")}`;
}

export function generateTicketCode(): string {
  const bytes = crypto.randomBytes(TICKET_CODE_LENGTH);
  let code = "";
  for (let i = 0; i < TICKET_CODE_LENGTH; i += 1) {
    code += TICKET_CODE_ALPHABET[bytes[i] & 31];
  }
  return code;
}

export function computeSeatSummary(input: SeatSummaryInput): SeatSummary {
  const occupiedSeats = input.pendingCount + input.confirmedCount;
  const availableSeats =
    input.status === "cancelled"
      ? 0
      : Math.max(0, input.capacity - occupiedSeats);

  return {
    capacity: input.capacity,
    occupiedSeats,
    availableSeats,
    pendingCount: input.pendingCount,
    confirmedCount: input.confirmedCount,
  };
}

export async function getEventSeatAvailability(
  eventId: string,
  client?: PoolClient
): Promise<SeatSummary | null> {
  const result = await runQuery<SeatAvailabilityDbRow>(
    `SELECT e.status,
            e.capacity,
            COUNT(t.id) FILTER (WHERE t.status = 'pending')::int AS pending_count,
            COUNT(t.id) FILTER (WHERE t.status = 'confirmed')::int AS confirmed_count
       FROM events e
       LEFT JOIN tickets t ON t.event_id = e.id
      WHERE e.id = $1
      GROUP BY e.id, e.status, e.capacity`,
    [eventId],
    client
  );

  if (result.rows.length === 0) {
    return null;
  }

  const row = result.rows[0];
  return computeSeatSummary({
    status: row.status,
    capacity: Number(row.capacity),
    pendingCount: Number(row.pending_count),
    confirmedCount: Number(row.confirmed_count),
  });
}

function normalizeAndValidateBuyerEmail(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw.trim().toLowerCase();
  if (!BUYER_EMAIL_REGEX.test(normalized)) {
    return null;
  }
  return normalized;
}

export async function purchaseTicket(
  input: PurchaseTicketInput,
  gateway: PaymentGateway
): Promise<PurchaseTicketResult> {
  // 1. Validação de entrada ANTES de abrir transação ou tocar no banco (F3-CA02, R06, F8-CA04)
  if (input.channel !== "web" && input.channel !== "partner_api") {
    throw new PurchaseDomainError(
      "invalid_request",
      422,
      "Canal de compra inválido.",
      "invalid_channel"
    );
  }

  const cardValidation = gateway.validateCard(input.cardNumber);
  if (!cardValidation.valid) {
    throw new PurchaseDomainError(
      "invalid_request",
      422,
      cardValidation.message,
      "invalid_card_number"
    );
  }

  let participantId: string | null = null;
  let buyerEmail: string | null = null;

  if (input.channel === "web") {
    if (
      typeof input.participantId !== "string" ||
      input.participantId.trim().length === 0
    ) {
      throw new PurchaseDomainError(
        "invalid_request",
        422,
        "Participante autenticado é obrigatório.",
        "invalid_participant"
      );
    }
    participantId = input.participantId.trim();
  } else {
    const validatedEmail = normalizeAndValidateBuyerEmail(input.buyerEmail);
    if (!validatedEmail) {
      throw new PurchaseDomainError(
        "invalid_request",
        422,
        "Informe um e-mail de comprador válido.",
        "invalid_buyer_email"
      );
    }
    buyerEmail = validatedEmail;
  }

  const eventId = typeof input.eventId === "string" ? input.eventId.trim() : "";
  if (eventId.length === 0) {
    throw new PurchaseDomainError(
      "event_not_available",
      404,
      "Evento indisponível para compra."
    );
  }

  // 2. Transação ACID única no PostgreSQL com UPDATE condicional atômico (R07)
  return db.withTransaction(async (client) => {
    // Passo 2.1 — Reserva atômica de vaga + elegibilidade + snapshot de preço (R02, R03, R07)
    const reserveResult = await client.query<ReservedEventDbRow>(
      `UPDATE events
          SET occupied_seats = occupied_seats + 1,
              updated_at = NOW()
        WHERE id = $1
          AND status = 'published'
          AND occupied_seats < capacity
       RETURNING id, name, price_cents, capacity, occupied_seats`,
      [eventId]
    );

    if ((reserveResult.rowCount ?? reserveResult.rows.length) === 0) {
      const checkResult = await client.query<EventAvailabilityCheckRow>(
        `SELECT id, status, capacity, occupied_seats
           FROM events
          WHERE id = $1`,
        [eventId]
      );

      if (
        checkResult.rows.length === 0 ||
        checkResult.rows[0].status !== "published"
      ) {
        throw new PurchaseDomainError(
          "event_not_available",
          404,
          "Evento indisponível para compra."
        );
      }

      throw new PurchaseDomainError("sold_out", 409, "Ingressos esgotados");
    }

    const eventRow = reserveResult.rows[0];
    const priceCents = Number(eventRow.price_cents);
    const capacity = Number(eventRow.capacity);
    const occupiedSeats = Number(eventRow.occupied_seats);

    // Passo 2.2 — Geração de ticketId e submissão não bloqueante ao gateway F4 na mesma transação
    const ticketId = generateTicketId();
    const charge = await gateway.submitCharge(
      {
        referenceId: ticketId,
        cardNumber: cardValidation.cardNumber,
      },
      client
    );

    // Passo 2.3 — Criação do ingresso pending com código único (retry via SAVEPOINT em colisão 23505)
    let insertedRow: TicketDbRow | null = null;
    for (let attempt = 0; attempt < MAX_CODE_INSERT_ATTEMPTS; attempt += 1) {
      const code = generateTicketCode();
      await client.query("SAVEPOINT insert_ticket_attempt");
      try {
        const insertResult = await client.query<TicketDbRow>(
          `INSERT INTO tickets (
             id,
             event_id,
             participant_id,
             buyer_email,
             code,
             status,
             price_cents,
             checked_in,
             channel,
             decide_at
           )
           VALUES ($1, $2, $3, $4, $5, 'pending', $6, FALSE, $7, $8)
           RETURNING *`,
          [
            ticketId,
            eventRow.id,
            participantId,
            buyerEmail,
            code,
            priceCents,
            input.channel,
            charge.decideAt.toISOString(),
          ]
        );
        await client.query("RELEASE SAVEPOINT insert_ticket_attempt");
        insertedRow = insertResult.rows[0];
        break;
      } catch (err) {
        await client.query("ROLLBACK TO SAVEPOINT insert_ticket_attempt");
        if (
          !isTicketCodeUniqueViolation(err) ||
          attempt === MAX_CODE_INSERT_ATTEMPTS - 1
        ) {
          throw err;
        }
      }
    }

    if (!insertedRow) {
      throw new Error("Não foi possível gerar um código único para o ingresso.");
    }

    return {
      ticket: mapRowToTicketRecord(insertedRow),
      event: {
        id: eventRow.id,
        name: eventRow.name,
        priceCents,
        capacity,
        occupiedSeats,
        availableSeats: Math.max(0, capacity - occupiedSeats),
      },
    };
  });
}

export async function applyGatewayDecision(
  decisionEvent: PaymentDecisionEvent
): Promise<boolean> {
  return db.withTransaction(async (client) => {
    const lookupResult = await client.query<{ event_id: string }>(
      `SELECT event_id FROM tickets WHERE id = $1`,
      [decisionEvent.referenceId]
    );

    if (lookupResult.rows.length === 0) {
      // No-op idempotente (ex.: cobrança de teste isolado da F4 sem ticket)
      return false;
    }

    const eventId = lookupResult.rows[0].event_id;

    // Adquire lock na linha do evento primeiro (ordem canônica events -> tickets)
    const eventResult = await client.query<{
      id: string;
      status: EventStatus;
      occupied_seats: number;
    }>(
      `SELECT id, status, occupied_seats
         FROM events
        WHERE id = $1
          FOR UPDATE`,
      [eventId]
    );

    if (
      eventResult.rows.length === 0 ||
      eventResult.rows[0].status === "cancelled"
    ) {
      // Guarda R11: ignora decisão tardia para evento cancelado
      return false;
    }

    const resolvedAtIso = toIsoString(decisionEvent.resolvedAt);

    if (decisionEvent.decision === "approved") {
      const updated = await client.query<{
        id: string;
        event_id: string;
        status: TicketStatus;
      }>(
        `UPDATE tickets
            SET status = 'confirmed',
                resolved_at = $2,
                updated_at = NOW()
          WHERE id = $1
            AND status = 'pending'
         RETURNING id, event_id, status`,
        [decisionEvent.referenceId, resolvedAtIso]
      );
      return (updated.rowCount ?? updated.rows.length) === 1;
    }

    if (decisionEvent.decision === "declined") {
      const updated = await client.query<{
        id: string;
        event_id: string;
        status: TicketStatus;
      }>(
        `UPDATE tickets
            SET status = 'declined',
                resolved_at = $2,
                updated_at = NOW()
          WHERE id = $1
            AND status = 'pending'
         RETURNING id, event_id, status`,
        [decisionEvent.referenceId, resolvedAtIso]
      );

      if ((updated.rowCount ?? updated.rows.length) === 1) {
        await client.query(
          `UPDATE events
              SET occupied_seats = GREATEST(0, occupied_seats - 1),
                  updated_at = NOW()
            WHERE id = $1`,
          [eventId]
        );
        return true;
      }

      return false;
    }

    return false;
  });
}

export async function getTicketById(
  ticketId: string,
  client?: PoolClient
): Promise<TicketRecord | null> {
  const result = await runQuery<TicketDbRow>(
    `SELECT * FROM tickets WHERE id = $1`,
    [ticketId],
    client
  );

  if (result.rows.length === 0) {
    return null;
  }

  return mapRowToTicketRecord(result.rows[0]);
}

export async function listParticipantTickets(
  participantId: string
): Promise<TicketWithEventContext[]> {
  const result = await db.query<TicketWithEventDbRow>(
    `SELECT t.id, t.event_id, t.participant_id, t.buyer_email, t.code,
            t.status, t.price_cents, t.checked_in, t.channel,
            t.decide_at, t.resolved_at, t.created_at, t.updated_at,
            e.name AS event_name, e.starts_at AS event_starts_at,
            e.location AS event_location, e.status AS event_status
       FROM tickets t
       JOIN events e ON e.id = t.event_id
      WHERE t.participant_id = $1
      ORDER BY t.created_at DESC, t.id DESC`,
    [participantId]
  );

  return result.rows.map(mapRowToTicketWithEvent);
}

// D3 (F5 — Check-in)
export async function findTicketByCodeWithEvent(
  code: string,
  client?: PoolClient
): Promise<TicketWithEventContext | null> {
  const normalized = code.trim();
  if (normalized.length === 0) {
    return null;
  }

  const result = await runQuery<TicketWithEventDbRow>(
    `SELECT t.id, t.event_id, t.participant_id, t.buyer_email, t.code,
            t.status, t.price_cents, t.checked_in, t.channel,
            t.decide_at, t.resolved_at, t.created_at, t.updated_at,
            e.name AS event_name, e.starts_at AS event_starts_at,
            e.location AS event_location, e.status AS event_status
       FROM tickets t
       JOIN events e ON e.id = t.event_id
      WHERE t.code = $1`,
    [normalized],
    client
  );

  if (result.rows.length === 0) {
    return null;
  }

  return mapRowToTicketWithEvent(result.rows[0]);
}

export async function markTicketCheckedIn(
  ticketId: string,
  eventId: string,
  client?: PoolClient
): Promise<TicketRecord | null> {
  const result = await runQuery<TicketDbRow>(
    `UPDATE tickets t
        SET checked_in = TRUE,
            updated_at = NOW()
       FROM events e
      WHERE t.id = $1
        AND t.event_id = $2
        AND t.event_id = e.id
        AND e.status <> 'cancelled'
        AND t.status = 'confirmed'
        AND t.checked_in = FALSE
     RETURNING t.*`,
    [ticketId, eventId],
    client
  );

  if (result.rows.length === 0) {
    return null;
  }

  return mapRowToTicketRecord(result.rows[0]);
}

// D5 (F6 — Cancelamento)
export async function cancelEventTickets(
  eventId: string,
  client: PoolClient
): Promise<{ cancelledCount: number; refundedCount: number }> {
  const refundedResult = await client.query<{ id: string }>(
    `UPDATE tickets
        SET status = 'refunded',
            updated_at = NOW()
      WHERE event_id = $1
        AND status = 'confirmed'
     RETURNING id`,
    [eventId]
  );

  const cancelledResult = await client.query<{ id: string }>(
    `UPDATE tickets
        SET status = 'cancelled',
            updated_at = NOW()
      WHERE event_id = $1
        AND status = 'pending'
     RETURNING id`,
    [eventId]
  );

  await client.query(
    `UPDATE events
        SET occupied_seats = 0,
            updated_at = NOW()
      WHERE id = $1`,
    [eventId]
  );

  return {
    cancelledCount: cancelledResult.rowCount ?? cancelledResult.rows.length,
    refundedCount: refundedResult.rowCount ?? refundedResult.rows.length,
  };
}

// D7 (F7 — Painel) e D5 (F6)
export async function listTicketsByEventId(
  eventId: string,
  client?: PoolClient
): Promise<TicketRecord[]> {
  const result = await runQuery<TicketDbRow>(
    `SELECT *
       FROM tickets
      WHERE event_id = $1
      ORDER BY created_at DESC, id DESC`,
    [eventId],
    client
  );

  return result.rows.map(mapRowToTicketRecord);
}

export async function getEventTicketStats(
  eventId: string,
  client?: PoolClient
): Promise<EventTicketStats> {
  const result = await runQuery<EventTicketStatsDbRow>(
    `SELECT COUNT(*) FILTER (WHERE status = 'confirmed')::int AS confirmed_count,
            COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
            COUNT(*) FILTER (WHERE status = 'confirmed' AND checked_in = TRUE)::int AS checked_in_count,
            COUNT(*) FILTER (WHERE status = 'declined')::int AS declined_count,
            COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled_count,
            COUNT(*) FILTER (WHERE status = 'refunded')::int AS refunded_count,
            COALESCE(SUM(price_cents) FILTER (WHERE status = 'confirmed'), 0)::bigint AS revenue_cents
       FROM tickets
      WHERE event_id = $1`,
    [eventId],
    client
  );

  const row = result.rows[0];
  if (!row) {
    return {
      confirmedCount: 0,
      pendingCount: 0,
      checkedInCount: 0,
      declinedCount: 0,
      cancelledCount: 0,
      refundedCount: 0,
      revenueCents: 0,
    };
  }

  return {
    confirmedCount: Number(row.confirmed_count),
    pendingCount: Number(row.pending_count),
    checkedInCount: Number(row.checked_in_count),
    declinedCount: Number(row.declined_count),
    cancelledCount: Number(row.cancelled_count),
    refundedCount: Number(row.refunded_count),
    revenueCents: Number(row.revenue_cents),
  };
}
