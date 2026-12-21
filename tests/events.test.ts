import { PoolClient, QueryResult, QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import * as db from "../src/db/pool";
import {
  cancelEvent,
  computeAvailableSeats,
  EventDomainError,
  EventRecord,
  EventStatus,
  formatPriceCents,
  parsePriceToCents,
  parseStartsAt,
  validateEventInput,
} from "../src/services/events";
import { renderEventManagePage } from "../src/views/events";
import { escapeHtml } from "../src/views/layout";

const FUTURE_DATE = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
  .toISOString()
  .slice(0, 19) + "Z";
const FUTURE_DATE_2 = new Date(Date.now() + 45 * 24 * 60 * 60 * 1000)
  .toISOString()
  .slice(0, 19) + "Z";
const PAST_DATE = new Date(Date.now() - 24 * 60 * 60 * 1000)
  .toISOString()
  .slice(0, 19) + "Z";

interface StoredEventRow {
  id: string;
  organizer_id: string;
  name: string;
  starts_at: Date;
  location: string;
  capacity: number;
  price_cents: number;
  status: EventStatus;
  occupied_seats: number;
  created_at: Date;
  updated_at: Date;
}

interface StoredAccountRow {
  id: string;
  name: string;
  email: string;
  role: "organizer" | "participant";
}

function createInMemoryDbMock() {
  const accounts = new Map<string, StoredAccountRow>([
    [
      "acc_orga",
      { id: "acc_orga", name: "Organizador A", email: "orga@catraca.test", role: "organizer" },
    ],
    [
      "acc_orgb",
      { id: "acc_orgb", name: "Organizador B", email: "orgb@catraca.test", role: "organizer" },
    ],
    [
      "acc_part",
      { id: "acc_part", name: "Participante Seed", email: "part@catraca.test", role: "participant" },
    ],
  ]);

  const events = new Map<string, StoredEventRow>();

  const executeQuery = async <T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = []
  ): Promise<QueryResult<T>> => {
    const sql = text.replace(/\s+/g, " ").trim();

    if (sql.startsWith("SET TRANSACTION ")) {
      return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT COUNT(*) FILTER (WHERE status = 'confirmed')")) {
      return {
        rows: [
          {
            confirmed_count: 0,
            pending_count: 0,
            checked_in_count: 0,
            declined_count: 0,
            cancelled_count: 0,
            refunded_count: 0,
            revenue_cents: "0",
          },
        ] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT id, name, email, role FROM accounts WHERE id = $1")) {
      const account = accounts.get(String(params[0]));
      return {
        rows: (account ? [{ ...account }] : []) as unknown as T[],
        rowCount: account ? 1 : 0,
      } as QueryResult<T>;
    }

    if (sql.startsWith("INSERT INTO events")) {
      const now = new Date();
      const row: StoredEventRow = {
        id: String(params[0]),
        organizer_id: String(params[1]),
        name: String(params[2]),
        starts_at: new Date(String(params[3])),
        location: String(params[4]),
        capacity: Number(params[5]),
        price_cents: Number(params[6]),
        status: "draft",
        occupied_seats: 0,
        created_at: now,
        updated_at: now,
      };
      events.set(row.id, row);
      return { rows: [{ ...row }] as unknown as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT * FROM events WHERE id = $1")) {
      const row = events.get(String(params[0]));
      return {
        rows: (row ? [{ ...row }] : []) as unknown as T[],
        rowCount: row ? 1 : 0,
      } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT * FROM events WHERE organizer_id = $1")) {
      const orgId = String(params[0]);
      const rows = Array.from(events.values())
        .filter((e) => e.organizer_id === orgId)
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .map((e) => ({ ...e }));
      return { rows: rows as unknown as T[], rowCount: rows.length } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT * FROM events WHERE status = 'published'")) {
      const rows = Array.from(events.values())
        .filter((e) => e.status === "published")
        .sort((a, b) => a.starts_at.getTime() - b.starts_at.getTime())
        .map((e) => ({ ...e }));
      return { rows: rows as unknown as T[], rowCount: rows.length } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE events SET name = $2")) {
      const existing = events.get(String(params[0]));
      if (!existing) {
        return { rows: [] as unknown as T[], rowCount: 0 } as QueryResult<T>;
      }
      const nextCapacity = Number(params[4]);
      if (nextCapacity < existing.occupied_seats) {
        throw new Error("violates check constraint chk_events_capacity_ge_occupied");
      }
      existing.name = String(params[1]);
      existing.starts_at = new Date(String(params[2]));
      existing.location = String(params[3]);
      existing.capacity = nextCapacity;
      existing.price_cents = Number(params[5]);
      existing.updated_at = new Date();
      return { rows: [{ ...existing }] as unknown as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE events SET status = 'published'")) {
      const existing = events.get(String(params[0]));
      if (!existing) {
        return { rows: [] as unknown as T[], rowCount: 0 } as QueryResult<T>;
      }
      existing.status = "published";
      existing.updated_at = new Date();
      return { rows: [{ ...existing }] as unknown as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE events SET status = 'cancelled'")) {
      const existing = events.get(String(params[0]));
      if (!existing) {
        return { rows: [] as unknown as T[], rowCount: 0 } as QueryResult<T>;
      }
      existing.status = "cancelled";
      existing.updated_at = new Date();
      return { rows: [{ ...existing }] as unknown as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE tickets SET status = 'refunded'")) {
      return { rows: [] as unknown as T[], rowCount: 0 } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE tickets SET status = 'cancelled'")) {
      return { rows: [] as unknown as T[], rowCount: 0 } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE events SET occupied_seats = 0")) {
      const existing = events.get(String(params[0]));
      if (existing) {
        existing.occupied_seats = 0;
        existing.updated_at = new Date();
      }
      return { rows: [] as unknown as T[], rowCount: existing ? 1 : 0 } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE events SET occupied_seats = $2 WHERE id = $1")) {
      const existing = events.get(String(params[0]));
      if (existing) {
        existing.occupied_seats = Number(params[1]);
      }
      return { rows: [] as unknown as T[], rowCount: existing ? 1 : 0 } as QueryResult<T>;
    }

    if (sql.startsWith("DELETE FROM events WHERE id = $1")) {
      const deleted = events.delete(String(params[0]));
      return { rows: [] as unknown as T[], rowCount: deleted ? 1 : 0 } as QueryResult<T>;
    }

    throw new Error(`Query não suportada pelo mock in-memory: ${sql}`);
  };

  return {
    query: executeQuery,
    withTransaction: async <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> => {
      const fakeClient = {
        query: executeQuery,
      } as unknown as PoolClient;
      return fn(fakeClient);
    },
  };
}

async function isRealCatracaDbAvailable(): Promise<boolean> {
  try {
    const acc = await db.query(
      "SELECT id FROM accounts WHERE id = 'acc_orga' LIMIT 1"
    );
    await db.query("SELECT id FROM events LIMIT 1");
    return acc.rows.length === 1;
  } catch {
    return false;
  }
}

describe("F1 — Validações puras e utilitários de domínio (R01, R05)", () => {
  it("parsePriceToCents converte strings pt-BR, ponto e números com exatidão inteira", () => {
    expect(parsePriceToCents("100,00")).toBe(10000);
    expect(parsePriceToCents("100.00")).toBe(10000);
    expect(parsePriceToCents("100")).toBe(10000);
    expect(parsePriceToCents("75,50")).toBe(7550);
    expect(parsePriceToCents("75,5")).toBe(7550);
    expect(parsePriceToCents("1.234,56")).toBe(123456);
    expect(parsePriceToCents("R$ 150,50")).toBe(15050);
    expect(parsePriceToCents(100)).toBe(10000);
    expect(parsePriceToCents(150.5)).toBe(15050);
    expect(parsePriceToCents(19.99)).toBe(1999);
  });

  it("parsePriceToCents rejeita zero, negativos, mais de 2 casas e formatos inválidos", () => {
    expect(parsePriceToCents(0)).toBeNull();
    expect(parsePriceToCents(-50)).toBeNull();
    expect(parsePriceToCents(NaN)).toBeNull();
    expect(parsePriceToCents(10.123)).toBeNull();
    expect(parsePriceToCents("0")).toBeNull();
    expect(parsePriceToCents("0,00")).toBeNull();
    expect(parsePriceToCents("-10,00")).toBeNull();
    expect(parsePriceToCents("100,123")).toBeNull();
    expect(parsePriceToCents("abc")).toBeNull();
    expect(parsePriceToCents("")).toBeNull();
  });

  it("formatPriceCents formata centavos em reais padrão brasileiro", () => {
    expect(formatPriceCents(10000)).toBe("R$ 100,00");
    expect(formatPriceCents(7550)).toBe("R$ 75,50");
    expect(formatPriceCents(35000)).toBe("R$ 350,00");
    expect(formatPriceCents(123456)).toBe("R$ 1.234,56");
  });

  it("parseStartsAt interpreta ISO-8601 e datetime-local (-03:00) e rejeita datas inexistentes", () => {
    const iso = parseStartsAt("2027-01-15T21:00:00-03:00");
    expect(iso?.toISOString()).toBe("2027-01-16T00:00:00.000Z");

    const local = parseStartsAt("2027-06-15T19:00");
    expect(local?.toISOString()).toBe("2027-06-15T22:00:00.000Z");

    expect(parseStartsAt("2028-02-29T10:00")).not.toBeNull();
    expect(parseStartsAt("2027-02-29T10:00")).toBeNull();
    expect(parseStartsAt("2027-02-31T10:00")).toBeNull();
    expect(parseStartsAt("2027-13-01T10:00")).toBeNull();
    expect(parseStartsAt("invalid")).toBeNull();
  });

  it("validateEventInput aceita evento válido e rejeita data passada, lotação inválida, preço <= 0 e campos vazios", () => {
    const now = new Date("2026-12-01T12:00:00Z");

    const valid = validateEventInput(
      {
        name: "  Jazz no Porão  ",
        startsAt: "2027-01-15T21:00:00-03:00",
        location: "  Rua Augusta, 120 ",
        capacity: 5,
        priceCents: 10000,
      },
      now
    );
    expect(valid.name).toBe("Jazz no Porão");
    expect(valid.location).toBe("Rua Augusta, 120");
    expect(valid.capacity).toBe(5);
    expect(valid.priceCents).toBe(10000);

    // Data no passado
    expect(() =>
      validateEventInput(
        {
          name: "Passado",
          startsAt: "2026-11-30T21:00:00Z",
          location: "Bar",
          capacity: 10,
          priceCents: 5000,
        },
        now
      )
    ).toThrow(EventDomainError);

    // Lotação decimal ou < 1
    for (const badCapacity of [0, -1, 2.5, "0", "2.5", "abc"]) {
      expect(() =>
        validateEventInput(
          {
            name: "Show",
            startsAt: "2027-01-15T21:00:00Z",
            location: "Bar",
            capacity: badCapacity,
            priceCents: 5000,
          },
          now
        )
      ).toThrow(EventDomainError);
    }

    // Preço <= 0
    for (const badPrice of [0, -100, 10.5]) {
      expect(() =>
        validateEventInput(
          {
            name: "Show",
            startsAt: "2027-01-15T21:00:00Z",
            location: "Bar",
            capacity: 10,
            priceCents: badPrice,
          },
          now
        )
      ).toThrow(EventDomainError);
    }

    // Nome / local vazios
    expect(() =>
      validateEventInput(
        {
          name: "   ",
          startsAt: "2027-01-15T21:00:00Z",
          location: "",
          capacity: 10,
          priceCents: 5000,
        },
        now
      )
    ).toThrow(EventDomainError);
  });

  it("computeAvailableSeats retorna 0 para evento cancelado e capacity - occupiedSeats nos demais estados", () => {
    expect(
      computeAvailableSeats({ status: "draft", capacity: 10, occupiedSeats: 0 })
    ).toBe(10);
    expect(
      computeAvailableSeats({ status: "published", capacity: 8, occupiedSeats: 3 })
    ).toBe(5);
    expect(
      computeAvailableSeats({ status: "cancelled", capacity: 8, occupiedSeats: 3 })
    ).toBe(0);
  });

  it("views SSR escapam HTML e renderizam seções obrigatórias conforme o estado do evento", () => {
    expect(escapeHtml(`<script>"a"&'b'</script>`)).toBe(
      "&lt;script&gt;&quot;a&quot;&amp;&#39;b&#39;&lt;/script&gt;"
    );

    const baseEvent: EventRecord = {
      id: "evt_test123456",
      organizerId: "acc_orga",
      name: `Show <script>alert(1)</script>`,
      startsAt: FUTURE_DATE,
      location: "Bar & Grill",
      capacity: 10,
      priceCents: 7550,
      status: "draft",
      occupiedSeats: 0,
      availableSeats: 10,
      createdAt: FUTURE_DATE,
      updatedAt: FUTURE_DATE,
    };

    const draftHtml = renderEventManagePage(baseEvent);
    expect(draftHtml).toContain(`id="event-summary"`);
    expect(draftHtml).toContain(`id="event-publish"`);
    expect(draftHtml).toContain(`id="event-edit"`);
    expect(draftHtml).toContain(`id="event-cancel"`);
    expect(draftHtml).toContain(`id="event-panel"`);
    expect(draftHtml).toContain(`id="event-checkin"`);
    expect(draftHtml).toContain("Rascunho");
    expect(draftHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(draftHtml).not.toContain("<script>alert(1)</script>");

    const cancelledHtml = renderEventManagePage({
      ...baseEvent,
      status: "cancelled",
      availableSeats: 0,
    });
    expect(cancelledHtml).toContain("Evento cancelado");
    expect(cancelledHtml).not.toContain(`/organizer/events/${baseEvent.id}/edit`);
    expect(cancelledHtml).not.toContain(`/organizer/events/${baseEvent.id}/publish`);
  });
});

describe("F1 — Fluxo HTTP completo de Eventos (F1-CA01..F1-CA07 e CF-11)", () => {
  const app = buildApp({ logger: false });
  const createdEventIds: string[] = [];
  let useRealDb = false;

  beforeAll(async () => {
    useRealDb = await isRealCatracaDbAvailable();
    if (!useRealDb) {
      const mock = createInMemoryDbMock();
      vi.spyOn(db, "query").mockImplementation(mock.query);
      vi.spyOn(db, "withTransaction").mockImplementation(mock.withTransaction);
    }
  });

  afterAll(async () => {
    if (useRealDb) {
      for (const id of createdEventIds) {
        await db.query("DELETE FROM events WHERE id = $1", [id]);
      }
      await db.closePool();
    } else {
      vi.restoreAllMocks();
    }
    await app.close();
  });

  it("cria evento válido em draft, rejeita inválidos, publica, edita lotação/preço, cancela e aplica isolamento R13", async () => {
    // 1. F1-CA01 + F1-CA03: Criar evento válido (mesmo enviando status: published, nasce draft)
    const createRes = await app.inject({
      method: "POST",
      url: "/organizer/events",
      headers: {
        "x-organizer-id": "acc_orga",
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Jazz no Porão",
        startsAt: FUTURE_DATE,
        location: "Rua Augusta, 120",
        capacity: 5,
        priceCents: 10000,
        status: "published",
      },
    });

    expect(createRes.statusCode).toBe(201);
    const createdBody = createRes.json();
    expect(createdBody.event.id).toMatch(/^evt_[0-9a-f]{12}$/);
    expect(createdBody.event.name).toBe("Jazz no Porão");
    expect(createdBody.event.location).toBe("Rua Augusta, 120");
    expect(createdBody.event.capacity).toBe(5);
    expect(createdBody.event.priceCents).toBe(10000);
    expect(createdBody.event.status).toBe("draft");
    expect(createdBody.event.occupiedSeats).toBe(0);
    expect(createdBody.event.availableSeats).toBe(5);
    expect(createdBody.manageUrl).toBe(`/organizer/events/${createdBody.event.id}`);

    const eventId: string = createdBody.event.id;
    createdEventIds.push(eventId);

    // 2. F1-CA02: Rejeições de criação inválida (422)
    const invalidPayloads = [
      { name: "Passado", startsAt: PAST_DATE, location: "Bar", capacity: 10, priceCents: 5000 },
      { name: "Zero", startsAt: FUTURE_DATE, location: "Bar", capacity: 0, priceCents: 5000 },
      { name: "Decimal", startsAt: FUTURE_DATE, location: "Bar", capacity: 2.5, priceCents: 5000 },
      { name: "Gratis", startsAt: FUTURE_DATE, location: "Bar", capacity: 10, priceCents: 0 },
      { name: "Negativo", startsAt: FUTURE_DATE, location: "Bar", capacity: 10, priceCents: -100 },
      { name: "   ", startsAt: FUTURE_DATE, location: "Bar", capacity: 10, priceCents: 5000 },
      { name: "Sem local", startsAt: FUTURE_DATE, location: "", capacity: 10, priceCents: 5000 },
    ];

    for (const payload of invalidPayloads) {
      const res = await app.inject({
        method: "POST",
        url: "/organizer/events",
        headers: {
          "x-organizer-id": "acc_orga",
          "content-type": "application/json",
          accept: "application/json",
        },
        payload,
      });
      expect(res.statusCode).toBe(422);
      const body = res.json();
      expect(body.error).toBe("validation_error");
      expect(Array.isArray(body.messages)).toBe(true);
      expect(body.messages.length).toBeGreaterThan(0);
    }

    // 3. F1-CA03: Evento draft não aparece na vitrine pública (JSON nem HTML)
    const showcaseDraftJson = await app.inject({
      method: "GET",
      url: "/",
      headers: { accept: "application/json" },
    });
    expect(showcaseDraftJson.statusCode).toBe(200);
    expect(
      showcaseDraftJson.json().events.some((e: EventRecord) => e.id === eventId)
    ).toBe(false);

    const showcaseDraftHtml = await app.inject({ method: "GET", url: "/" });
    expect(showcaseDraftHtml.statusCode).toBe(200);
    expect(showcaseDraftHtml.body).not.toContain(eventId);

    // 4. F1-CA02 na edição: tentar editar com data passada ou campos inválidos retorna 422
    const invalidEditRes = await app.inject({
      method: "PATCH",
      url: `/organizer/events/${eventId}`,
      headers: {
        "x-organizer-id": "acc_orga",
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Jazz Editado",
        startsAt: PAST_DATE,
        location: "Rua Augusta, 120",
        capacity: 5,
        priceCents: 10000,
      },
    });
    expect(invalidEditRes.statusCode).toBe(422);
    expect(invalidEditRes.json().error).toBe("validation_error");

    // Cancelar evento ainda em draft deve retornar 409 invalid_status_transition
    const cancelDraftRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/cancel`,
      headers: {
        "x-organizer-id": "acc_orga",
        accept: "application/json",
      },
    });
    expect(cancelDraftRes.statusCode).toBe(409);
    expect(cancelDraftRes.json().error).toBe("invalid_status_transition");

    // 5. F1-CA04: Publicar evento e verificar aparição imediata na vitrine
    const publishRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/publish`,
      headers: {
        "x-organizer-id": "acc_orga",
        accept: "application/json",
      },
    });
    expect(publishRes.statusCode).toBe(200);
    expect(publishRes.json().event.status).toBe("published");

    const showcasePubJson = await app.inject({
      method: "GET",
      url: "/",
      headers: { accept: "application/json" },
    });
    const pubItem = showcasePubJson
      .json()
      .events.find((e: EventRecord) => e.id === eventId);
    expect(pubItem).toBeDefined();
    expect(pubItem.status).toBe("published");
    expect(pubItem.priceCents).toBe(10000);
    expect(pubItem.availableSeats).toBe(5);

    const showcasePubHtml = await app.inject({ method: "GET", url: "/" });
    expect(showcasePubHtml.body).toContain("Jazz no Porão");
    expect(showcasePubHtml.body).toContain("Rua Augusta, 120");
    expect(showcasePubHtml.body).toContain("R$ 100,00");

    // 6. F1-CA05: Edição de lotação frente a occupied_seats = 3
    await db.query("UPDATE events SET occupied_seats = $2 WHERE id = $1", [
      eventId,
      3,
    ]);

    const reduceBelowRes = await app.inject({
      method: "PATCH",
      url: `/organizer/events/${eventId}`,
      headers: {
        "x-organizer-id": "acc_orga",
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Jazz no Porão",
        startsAt: FUTURE_DATE,
        location: "Rua Augusta, 120",
        capacity: 2,
        priceCents: 10000,
      },
    });
    expect(reduceBelowRes.statusCode).toBe(422);
    expect(reduceBelowRes.json().error).toBe("capacity_below_occupied");

    const equalCapacityRes = await app.inject({
      method: "PATCH",
      url: `/organizer/events/${eventId}`,
      headers: {
        "x-organizer-id": "acc_orga",
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Jazz no Porão",
        startsAt: FUTURE_DATE,
        location: "Rua Augusta, 120",
        capacity: 3,
        priceCents: 10000,
      },
    });
    expect(equalCapacityRes.statusCode).toBe(200);
    expect(equalCapacityRes.json().event.capacity).toBe(3);
    expect(equalCapacityRes.json().event.availableSeats).toBe(0);

    // 7. F1-CA05 + F1-CA06: Aumentar lotação para 8 e alterar preço para 15000
    const increaseAndRepriceRes = await app.inject({
      method: "PATCH",
      url: `/organizer/events/${eventId}`,
      headers: {
        "x-organizer-id": "acc_orga",
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Jazz no Porão",
        startsAt: FUTURE_DATE_2,
        location: "Rua Augusta, 120",
        capacity: 8,
        priceCents: 15000,
      },
    });
    expect(increaseAndRepriceRes.statusCode).toBe(200);
    expect(increaseAndRepriceRes.json().event.capacity).toBe(8);
    expect(increaseAndRepriceRes.json().event.priceCents).toBe(15000);
    expect(increaseAndRepriceRes.json().event.availableSeats).toBe(5);

    const showcaseRepricedHtml = await app.inject({ method: "GET", url: "/" });
    expect(showcaseRepricedHtml.body).toContain("R$ 150,00");

    // 8. F1-V10: Cancelamento irreversível
    const cancelRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/cancel`,
      headers: {
        "x-organizer-id": "acc_orga",
        accept: "application/json",
      },
    });
    expect(cancelRes.statusCode).toBe(200);
    expect(cancelRes.json().event.status).toBe("cancelled");
    expect(cancelRes.json().event.availableSeats).toBe(0);

    // Saiu da vitrine
    const showcaseAfterCancel = await app.inject({
      method: "GET",
      url: "/",
      headers: { accept: "application/json" },
    });
    expect(
      showcaseAfterCancel.json().events.some((e: EventRecord) => e.id === eventId)
    ).toBe(false);

    // Edição e republicação pós-cancelamento retornam 409 event_cancelled
    const editCancelledRes = await app.inject({
      method: "PATCH",
      url: `/organizer/events/${eventId}`,
      headers: {
        "x-organizer-id": "acc_orga",
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Tentativa",
        startsAt: FUTURE_DATE_2,
        location: "Outro",
        capacity: 10,
        priceCents: 20000,
      },
    });
    expect(editCancelledRes.statusCode).toBe(409);
    expect(editCancelledRes.json().error).toBe("event_cancelled");

    const republishRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/publish`,
      headers: {
        "x-organizer-id": "acc_orga",
        accept: "application/json",
      },
    });
    expect(republishRes.statusCode).toBe(409);
    expect(republishRes.json().error).toBe("event_cancelled");

    // HTML pós-cancelamento não exibe formulário de edição nem botão de publicar
    const cancelledHtmlRes = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: { "x-organizer-id": "acc_orga" },
    });
    expect(cancelledHtmlRes.statusCode).toBe(200);
    expect(cancelledHtmlRes.body).toContain("Cancelado");
    expect(cancelledHtmlRes.body).toContain("Evento cancelado");
    expect(cancelledHtmlRes.body).not.toContain(`/organizer/events/${eventId}/edit`);
    expect(cancelledHtmlRes.body).not.toContain(`/organizer/events/${eventId}/publish`);
  });

  it("suporta fluxo HTML form (303 PRG), página de gestão própria (F1-CA07) e isolamento entre organizadores (CF-11)", async () => {
    const formPayload = new URLSearchParams({
      name: "Workshop SDD",
      startsAt: "2027-06-15T19:00",
      location: "Auditório Central",
      capacity: "20",
      price: "75,50",
    }).toString();

    const createFormRes = await app.inject({
      method: "POST",
      url: "/organizer/events",
      headers: {
        "x-organizer-id": "acc_orga",
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: formPayload,
    });

    expect(createFormRes.statusCode).toBe(303);
    const location = createFormRes.headers.location;
    expect(location).toMatch(/^\/organizer\/events\/evt_[0-9a-f]{12}$/);
    const formEventId = String(location).replace("/organizer/events/", "");
    createdEventIds.push(formEventId);

    // Página de gestão em draft
    const draftPage = await app.inject({
      method: "GET",
      url: `/organizer/events/${formEventId}`,
      headers: { "x-organizer-id": "acc_orga" },
    });
    expect(draftPage.statusCode).toBe(200);
    expect(draftPage.body).toContain("Workshop SDD");
    expect(draftPage.body).toContain("Auditório Central");
    expect(draftPage.body).toContain("R$ 75,50");
    expect(draftPage.body).toContain("Rascunho");
    expect(draftPage.body).toContain(`id="event-summary"`);
    expect(draftPage.body).toContain(`id="event-edit"`);
    expect(draftPage.body).toContain(`/organizer/events/${formEventId}/edit`);
    expect(draftPage.body).toContain(`id="event-publish"`);
    expect(draftPage.body).toContain(`/organizer/events/${formEventId}/publish`);
    expect(draftPage.body).toContain(`id="event-panel"`);
    expect(draftPage.body).toContain(`id="event-checkin"`);

    // Publicar via HTML (303 PRG)
    const pubFormRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${formEventId}/publish`,
      headers: { "x-organizer-id": "acc_orga" },
    });
    expect(pubFormRes.statusCode).toBe(303);
    expect(pubFormRes.headers.location).toBe(`/organizer/events/${formEventId}`);

    const publishedPage = await app.inject({
      method: "GET",
      url: `/organizer/events/${formEventId}`,
      headers: { "x-organizer-id": "acc_orga" },
    });
    expect(publishedPage.statusCode).toBe(200);
    expect(publishedPage.body).toContain("Publicado");
    expect(publishedPage.body).toContain(`/organizer/events/${formEventId}/cancel`);

    // Isolamento CF-11 / R13: Organizador B não vê evento de A nem acessa/edita
    const orgBListRes = await app.inject({
      method: "GET",
      url: "/organizer/events",
      headers: {
        "x-organizer-id": "acc_orgb",
        accept: "application/json",
      },
    });
    expect(orgBListRes.statusCode).toBe(200);
    expect(
      orgBListRes.json().events.some((e: EventRecord) => e.id === formEventId)
    ).toBe(false);

    const orgBGetHtml = await app.inject({
      method: "GET",
      url: `/organizer/events/${formEventId}`,
      headers: { "x-organizer-id": "acc_orgb" },
    });
    expect(orgBGetHtml.statusCode).toBe(403);
    expect(orgBGetHtml.body).not.toContain("Workshop SDD");
    expect(orgBGetHtml.body).not.toContain("Auditório Central");

    const orgBGetJson = await app.inject({
      method: "GET",
      url: `/organizer/events/${formEventId}`,
      headers: {
        "x-organizer-id": "acc_orgb",
        accept: "application/json",
      },
    });
    expect(orgBGetJson.statusCode).toBe(403);
    expect(orgBGetJson.json().error).toBe("forbidden");

    const orgBPatch = await app.inject({
      method: "PATCH",
      url: `/organizer/events/${formEventId}`,
      headers: {
        "x-organizer-id": "acc_orgb",
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Hack",
        startsAt: FUTURE_DATE_2,
        location: "X",
        capacity: 5,
        priceCents: 1000,
      },
    });
    expect(orgBPatch.statusCode).toBe(403);

    // Visitante (sem credencial) -> 401 sem vazar dados
    const visitorRes = await app.inject({
      method: "GET",
      url: `/organizer/events/${formEventId}`,
    });
    expect(visitorRes.statusCode).toBe(401);
    expect(visitorRes.body).not.toContain("Workshop SDD");

    // Participante (acc_part) -> 403 sem vazar dados
    const participantRes = await app.inject({
      method: "GET",
      url: `/organizer/events/${formEventId}`,
      headers: { "x-organizer-id": "acc_part" },
    });
    expect(participantRes.statusCode).toBe(403);
    expect(participantRes.body).not.toContain("Workshop SDD");

    // Handoff D4: cancelEvent aceita PoolClient transacional externo
    const cancelledViaTx = await db.withTransaction((client) =>
      cancelEvent(formEventId, "acc_orga", client)
    );
    expect(cancelledViaTx.status).toBe("cancelled");
  });

  it("edita preço via formulário HTML (campo `price`) e persiste em centavos — regressão do revisor", async () => {
    // Cria evento com preço R$100,00 via API (priceCents)
    const createRes = await app.inject({
      method: "POST",
      url: "/organizer/events",
      headers: {
        "x-organizer-id": "acc_orga",
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Show Repreço",
        startsAt: FUTURE_DATE,
        location: "Bar Central",
        capacity: 10,
        priceCents: 10000,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const eventId: string = createRes.json().event.id;
    createdEventIds.push(eventId);

    // Edita o preço para R$150,00 através do formulário HTML (campo `price`, em reais)
    const editForm = new URLSearchParams({
      name: "Show Repreço",
      startsAt: "2027-06-15T19:00",
      location: "Bar Central",
      capacity: "10",
      price: "150,00",
    }).toString();

    const editRes = await app.inject({
      method: "POST",
      url: `/organizer/events/${eventId}/edit`,
      headers: {
        "x-organizer-id": "acc_orga",
        "content-type": "application/x-www-form-urlencoded",
      },
      payload: editForm,
    });
    expect(editRes.statusCode).toBe(303);

    // O preço deve ter mudado para 15000 centavos (R$150,00), não permanecer 10000
    const getRes = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventId}`,
      headers: {
        "x-organizer-id": "acc_orga",
        accept: "application/json",
      },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().event.priceCents).toBe(15000);

    // Edição parcial via JSON mantém priceCents quando `price` não é enviado
    const partialRes = await app.inject({
      method: "PATCH",
      url: `/organizer/events/${eventId}`,
      headers: {
        "x-organizer-id": "acc_orga",
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { capacity: 12 },
    });
    expect(partialRes.statusCode).toBe(200);
    expect(partialRes.json().event.priceCents).toBe(15000);
  });
});
