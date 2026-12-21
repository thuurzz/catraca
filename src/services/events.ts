import crypto from "node:crypto";
import { PoolClient } from "pg";
import * as db from "../db/pool";

export type EventStatus = "draft" | "published" | "cancelled";

export interface EventRecord {
  id: string;
  organizerId: string;
  name: string;
  startsAt: string;
  location: string;
  capacity: number;
  priceCents: number;
  status: EventStatus;
  occupiedSeats: number;
  availableSeats: number;
  createdAt: string;
  updatedAt: string;
}

export interface EventRawInput {
  name?: unknown;
  startsAt?: unknown;
  location?: unknown;
  capacity?: unknown;
  priceCents?: unknown;
  price?: unknown;
}

export type CreateEventInput = EventRawInput;
export type UpdateEventInput = EventRawInput;

export interface ValidatedEventInput {
  name: string;
  startsAt: Date;
  location: string;
  capacity: number;
  priceCents: number;
}

export type EventDomainErrorCode =
  | "validation_error"
  | "capacity_below_occupied"
  | "not_found"
  | "forbidden"
  | "event_cancelled"
  | "invalid_status_transition";

export class EventDomainError extends Error {
  public readonly code: EventDomainErrorCode;
  public readonly statusCode: number;
  public readonly messages: string[];

  constructor(
    code: EventDomainErrorCode,
    statusCode: number,
    messages: string | string[]
  ) {
    const list = Array.isArray(messages) ? messages : [messages];
    super(list[0] ?? code);
    this.name = "EventDomainError";
    this.code = code;
    this.statusCode = statusCode;
    this.messages = list;
  }
}

interface EventDbRow {
  id: string;
  organizer_id: string;
  name: string;
  starts_at: Date | string;
  location: string;
  capacity: number;
  price_cents: number;
  status: EventStatus;
  occupied_seats: number;
  created_at: Date | string;
  updated_at: Date | string;
}

const DEFAULT_TIMEZONE_OFFSET = "-03:00";
const DEFAULT_OFFSET_MS = -3 * 60 * 60 * 1000;

export function generateEventId(): string {
  return `evt_${crypto.randomBytes(6).toString("hex")}`;
}

export function computeAvailableSeats(
  event: Pick<EventRecord, "status" | "capacity" | "occupiedSeats">
): number {
  if (event.status === "cancelled") {
    return 0;
  }
  return Math.max(0, event.capacity - event.occupiedSeats);
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapRowToEventRecord(row: EventDbRow): EventRecord {
  const capacity = Number(row.capacity);
  const occupiedSeats = Number(row.occupied_seats);
  const status = row.status;

  return {
    id: row.id,
    organizerId: row.organizer_id,
    name: row.name,
    startsAt: toIsoString(row.starts_at),
    location: row.location,
    capacity,
    priceCents: Number(row.price_cents),
    status,
    occupiedSeats,
    availableSeats: computeAvailableSeats({ status, capacity, occupiedSeats }),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

export function parseCapacity(raw: unknown): number | null {
  if (typeof raw === "number") {
    if (Number.isInteger(raw) && raw >= 1) {
      return raw;
    }
    return null;
  }

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      return parsed;
    }
    return null;
  }

  return null;
}

export function parsePriceCentsDirect(raw: unknown): number | null {
  if (typeof raw === "number") {
    if (Number.isInteger(raw) && raw > 0) {
      return raw;
    }
    return null;
  }

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
    return null;
  }

  return null;
}

export function parsePriceToCents(raw: unknown): number | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) {
      return null;
    }
    const asString = String(raw);
    if (!/^\d+(\.\d{1,2})?$/.test(asString)) {
      return null;
    }
    const cents = Math.round(raw * 100);
    return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
  }

  if (typeof raw === "string") {
    let cleaned = raw.trim();
    if (cleaned.length === 0) {
      return null;
    }

    cleaned = cleaned.replace(/^R\$\s*/i, "").trim();
    if (cleaned.length === 0) {
      return null;
    }

    let normalized = cleaned;
    if (cleaned.includes(",")) {
      if (cleaned.includes(".")) {
        if (!/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(cleaned)) {
          return null;
        }
        normalized = cleaned.replace(/\./g, "");
      }
      if (!/^\d+(,\d{1,2})?$/.test(normalized)) {
        return null;
      }
    } else if (!/^\d+(\.\d{1,2})?$/.test(normalized)) {
      return null;
    }

    const parts = normalized.split(/[.,]/);
    const reaisPart = parts[0];
    const centavosPart = (parts[1] ?? "").padEnd(2, "0");

    const reais = Number(reaisPart);
    const centavos = Number(centavosPart);
    const totalCents = reais * 100 + centavos;

    if (!Number.isSafeInteger(totalCents) || totalCents <= 0) {
      return null;
    }

    return totalCents;
  }

  return null;
}

export function formatPriceCents(priceCents: number): string {
  const abs = Math.abs(Math.trunc(priceCents));
  const reais = Math.floor(abs / 100);
  const centavos = String(abs % 100).padStart(2, "0");
  const formattedReais = String(reais).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  const sign = priceCents < 0 ? "-" : "";
  return `${sign}R$ ${formattedReais},${centavos}`;
}

export function formatPriceForInput(priceCents: number): string {
  const abs = Math.abs(Math.trunc(priceCents));
  const reais = Math.floor(abs / 100);
  const centavos = String(abs % 100).padStart(2, "0");
  return `${reais},${centavos}`;
}

const ISO_OR_LOCAL_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-](\d{2}):(\d{2}))?$/;

export function parseStartsAt(raw: unknown): Date | null {
  if (typeof raw !== "string") {
    return null;
  }

  const trimmed = raw.trim();
  const match = ISO_OR_LOCAL_DATE_RE.exec(trimmed);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] ? Number(match[6]) : 0;
  const tz = match[8];
  const tzHour = match[9] ? Number(match[9]) : 0;
  const tzMinute = match[10] ? Number(match[10]) : 0;

  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59) {
    return null;
  }
  if (tz && tz !== "Z" && (tzHour > 23 || tzMinute > 59)) {
    return null;
  }

  // Validate real calendar date (e.g., rejects 2027-02-31)
  const calendarCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarCheck.getUTCFullYear() !== year ||
    calendarCheck.getUTCMonth() !== month - 1 ||
    calendarCheck.getUTCDate() !== day
  ) {
    return null;
  }

  const normalized = tz ? trimmed : `${trimmed}${DEFAULT_TIMEZONE_OFFSET}`;
  const parsed = new Date(normalized);
  if (!Number.isFinite(parsed.getTime())) {
    return null;
  }

  return parsed;
}

function getShiftedLocalParts(startsAt: string | Date): {
  year: string;
  month: string;
  day: string;
  hour: string;
  minute: string;
} {
  const date = startsAt instanceof Date ? startsAt : new Date(startsAt);
  const shifted = new Date(date.getTime() + DEFAULT_OFFSET_MS);
  return {
    year: String(shifted.getUTCFullYear()).padStart(4, "0"),
    month: String(shifted.getUTCMonth() + 1).padStart(2, "0"),
    day: String(shifted.getUTCDate()).padStart(2, "0"),
    hour: String(shifted.getUTCHours()).padStart(2, "0"),
    minute: String(shifted.getUTCMinutes()).padStart(2, "0"),
  };
}

export function formatStartsAtForDisplay(startsAt: string | Date): string {
  const p = getShiftedLocalParts(startsAt);
  return `${p.day}/${p.month}/${p.year} às ${p.hour}:${p.minute} (-03:00)`;
}

export function formatStartsAtForInput(startsAt: string | Date): string {
  const p = getShiftedLocalParts(startsAt);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

export function validateEventInput(
  input: EventRawInput,
  now: Date = new Date()
): ValidatedEventInput {
  const messages: string[] = [];

  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (name.length === 0) {
    messages.push("O nome do evento é obrigatório.");
  }

  const location = typeof input.location === "string" ? input.location.trim() : "";
  if (location.length === 0) {
    messages.push("O local do evento é obrigatório.");
  }

  const parsedStartsAt = parseStartsAt(input.startsAt);
  if (!parsedStartsAt) {
    messages.push("A data e hora de início informada é inválida.");
  } else if (parsedStartsAt.getTime() <= now.getTime()) {
    messages.push("A data e hora de início deve estar no futuro.");
  }

  const capacity = parseCapacity(input.capacity);
  if (capacity === null) {
    messages.push("A lotação deve ser um número inteiro maior ou igual a 1.");
  }

  let priceCents: number | null = null;
  const hasPriceCents =
    input.priceCents !== undefined &&
    input.priceCents !== null &&
    input.priceCents !== "";
  const hasPrice =
    input.price !== undefined &&
    input.price !== null &&
    input.price !== "";

  if (hasPriceCents) {
    priceCents = parsePriceCentsDirect(input.priceCents);
  } else if (hasPrice) {
    priceCents = parsePriceToCents(input.price);
  }

  if (priceCents === null) {
    messages.push("O preço do ingresso deve ser um valor maior que zero.");
  }

  if (
    messages.length > 0 ||
    !parsedStartsAt ||
    capacity === null ||
    priceCents === null
  ) {
    throw new EventDomainError("validation_error", 422, messages);
  }

  return {
    name,
    startsAt: parsedStartsAt,
    location,
    capacity,
    priceCents,
  };
}

export async function createEvent(
  organizerId: string,
  input: CreateEventInput,
  now: Date = new Date()
): Promise<EventRecord> {
  const validated = validateEventInput(input, now);
  const id = generateEventId();

  const result = await db.query<EventDbRow>(
    `INSERT INTO events (id, organizer_id, name, starts_at, location, capacity, price_cents, status, occupied_seats)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', 0)
     RETURNING *`,
    [
      id,
      organizerId,
      validated.name,
      validated.startsAt.toISOString(),
      validated.location,
      validated.capacity,
      validated.priceCents,
    ]
  );

  return mapRowToEventRecord(result.rows[0]);
}

export async function getEventById(
  eventId: string,
  client?: PoolClient
): Promise<EventRecord | null> {
  const result = client
    ? await client.query<EventDbRow>(`SELECT * FROM events WHERE id = $1`, [eventId])
    : await db.query<EventDbRow>(`SELECT * FROM events WHERE id = $1`, [eventId]);

  if (result.rows.length === 0) {
    return null;
  }

  return mapRowToEventRecord(result.rows[0]);
}

export async function getOrganizerEventById(
  eventId: string,
  organizerId: string,
  client?: PoolClient
): Promise<EventRecord> {
  const event = await getEventById(eventId, client);
  if (!event) {
    throw new EventDomainError("not_found", 404, "Evento não encontrado.");
  }
  if (event.organizerId !== organizerId) {
    throw new EventDomainError("forbidden", 403, "Acesso negado.");
  }
  return event;
}

export async function listOrganizerEvents(organizerId: string): Promise<EventRecord[]> {
  const result = await db.query<EventDbRow>(
    `SELECT * FROM events
     WHERE organizer_id = $1
     ORDER BY created_at DESC, id DESC`,
    [organizerId]
  );

  return result.rows.map(mapRowToEventRecord);
}

export async function listPublishedEvents(): Promise<EventRecord[]> {
  const result = await db.query<EventDbRow>(
    `SELECT * FROM events
     WHERE status = 'published'
     ORDER BY starts_at ASC, created_at ASC`
  );

  return result.rows.map(mapRowToEventRecord);
}

function isProvided(v: unknown): boolean {
  return v !== undefined && v !== null;
}

export async function updateEvent(
  eventId: string,
  organizerId: string,
  input: UpdateEventInput,
  now: Date = new Date()
): Promise<EventRecord> {
  return db.withTransaction(async (client) => {
    const existingResult = await client.query<EventDbRow>(
      `SELECT * FROM events WHERE id = $1 FOR UPDATE`,
      [eventId]
    );

    if (existingResult.rows.length === 0) {
      throw new EventDomainError("not_found", 404, "Evento não encontrado.");
    }

    const existing = existingResult.rows[0];
    if (existing.organizer_id !== organizerId) {
      throw new EventDomainError("forbidden", 403, "Acesso negado.");
    }

    if (existing.status === "cancelled") {
      throw new EventDomainError(
        "event_cancelled",
        409,
        "Evento cancelado não pode ser editado."
      );
    }

    // O formulário HTML submete `price` (em reais), enquanto a API/JSON pode
    // submeter `priceCents`. Ambos precisam ser propagados para o validador,
    // que converte `price` → centavos via parsePriceToCents. Se `price` vier
    // preenchido (e `priceCents` não), o `priceCents` deve ficar ausente para
    // que o validador use o `price` — caso contrário o preço antigo prevaleceria.
    const merged: EventRawInput = {
      name: isProvided(input.name) ? input.name : existing.name,
      startsAt: isProvided(input.startsAt)
        ? input.startsAt
        : toIsoString(existing.starts_at),
      location: isProvided(input.location) ? input.location : existing.location,
      capacity: isProvided(input.capacity) ? input.capacity : Number(existing.capacity),
      priceCents: isProvided(input.priceCents)
        ? input.priceCents
        : isProvided(input.price)
          ? undefined
          : Number(existing.price_cents),
      price: isProvided(input.price) ? input.price : undefined,
    };
    const validated = validateEventInput(merged, now);
    const occupiedSeats = Number(existing.occupied_seats);

    if (validated.capacity < occupiedSeats) {
      throw new EventDomainError(
        "capacity_below_occupied",
        422,
        `A lotação não pode ser menor que as vagas ocupadas (${occupiedSeats}).`
      );
    }

    const updatedResult = await client.query<EventDbRow>(
      `UPDATE events
       SET name = $2,
           starts_at = $3,
           location = $4,
           capacity = $5,
           price_cents = $6,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        eventId,
        validated.name,
        validated.startsAt.toISOString(),
        validated.location,
        validated.capacity,
        validated.priceCents,
      ]
    );

    return mapRowToEventRecord(updatedResult.rows[0]);
  });
}

export async function publishEvent(
  eventId: string,
  organizerId: string
): Promise<EventRecord> {
  return db.withTransaction(async (client) => {
    const existingResult = await client.query<EventDbRow>(
      `SELECT * FROM events WHERE id = $1 FOR UPDATE`,
      [eventId]
    );

    if (existingResult.rows.length === 0) {
      throw new EventDomainError("not_found", 404, "Evento não encontrado.");
    }

    const existing = existingResult.rows[0];
    if (existing.organizer_id !== organizerId) {
      throw new EventDomainError("forbidden", 403, "Acesso negado.");
    }

    if (existing.status === "cancelled") {
      throw new EventDomainError(
        "event_cancelled",
        409,
        "Evento cancelado não pode ser republicado."
      );
    }

    if (existing.status !== "draft") {
      throw new EventDomainError(
        "invalid_status_transition",
        409,
        "Apenas eventos em rascunho podem ser publicados."
      );
    }

    const updatedResult = await client.query<EventDbRow>(
      `UPDATE events
       SET status = 'published',
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [eventId]
    );

    return mapRowToEventRecord(updatedResult.rows[0]);
  });
}

async function cancelEventWithClient(
  client: PoolClient,
  eventId: string,
  organizerId: string
): Promise<EventRecord> {
  const existingResult = await client.query<EventDbRow>(
    `SELECT * FROM events WHERE id = $1 FOR UPDATE`,
    [eventId]
  );

  if (existingResult.rows.length === 0) {
    throw new EventDomainError("not_found", 404, "Evento não encontrado.");
  }

  const existing = existingResult.rows[0];
  if (existing.organizer_id !== organizerId) {
    throw new EventDomainError("forbidden", 403, "Acesso negado.");
  }

  if (existing.status === "cancelled") {
    throw new EventDomainError(
      "event_cancelled",
      409,
      "O evento já está cancelado."
    );
  }

  if (existing.status !== "published") {
    throw new EventDomainError(
      "invalid_status_transition",
      409,
      "Apenas eventos publicados podem ser cancelados."
    );
  }

  const updatedResult = await client.query<EventDbRow>(
    `UPDATE events
     SET status = 'cancelled',
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [eventId]
  );

  return mapRowToEventRecord(updatedResult.rows[0]);
}

export async function cancelEvent(
  eventId: string,
  organizerId: string,
  client?: PoolClient
): Promise<EventRecord> {
  if (client) {
    return cancelEventWithClient(client, eventId, organizerId);
  }
  return db.withTransaction((txClient) =>
    cancelEventWithClient(txClient, eventId, organizerId)
  );
}
