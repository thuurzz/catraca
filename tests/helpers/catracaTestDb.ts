import type { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import * as db from "../../src/db/pool";
import type { EventStatus } from "../../src/services/events";
import type { TicketChannel, TicketStatus } from "../../src/services/tickets";
import { SESSION_COOKIE_NAME } from "../../src/utils/cookies";

interface StoredAccount {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  role: "organizer" | "participant";
}

interface StoredSession {
  token: string;
  account_id: string;
  expires_at: Date;
}

interface StoredEvent {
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

interface StoredTicket {
  id: string;
  event_id: string;
  participant_id: string | null;
  buyer_email: string | null;
  code: string;
  status: TicketStatus;
  price_cents: number;
  checked_in: boolean;
  channel: TicketChannel;
  decide_at: Date | null;
  resolved_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface StoredCharge {
  id: string;
  reference_id: string;
  card_last4: string;
  planned_decision: "approved" | "declined";
  status: "pending" | "approved" | "declined";
  decide_at: Date;
  resolved_at: Date | null;
  callback_delivered_at: Date | null;
  created_at: Date;
}

interface TxState {
  active: boolean;
  heldEventLocks: Map<string, () => void>;
  heldChargeLocks: Set<string>;
  undoLog: Array<() => void>;
  savepoints: Map<string, number>;
}

class AsyncKeyedMutex {
  private readonly queues = new Map<string, Promise<void>>();

  public async acquire(key: string): Promise<() => void> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    let releaseFn!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseFn = resolve;
    });
    const chained = previous.then(() => current);
    this.queues.set(key, chained);

    await previous;

    return () => {
      releaseFn();
      if (this.queues.get(key) === chained) {
        this.queues.delete(key);
      }
    };
  }
}

function makePgError(
  code: string,
  message: string,
  constraint?: string
): Error & { code: string; constraint?: string } {
  const err = new Error(message) as Error & {
    code: string;
    constraint?: string;
  };
  err.code = code;
  if (constraint) {
    err.constraint = constraint;
  }
  return err;
}

export async function isRealCatracaFullDbAvailable(): Promise<boolean> {
  try {
    const acc = await db.query(
      "SELECT id FROM accounts WHERE id IN ('acc_orga', 'acc_orgb', 'acc_part')"
    );
    await db.query("SELECT token FROM sessions LIMIT 1");
    await db.query("SELECT id FROM events LIMIT 1");
    await db.query("SELECT id FROM tickets LIMIT 1");
    await db.query("SELECT id FROM payment_charges LIMIT 1");
    return acc.rows.length === 3;
  } catch {
    return false;
  }
}

export function extractSessionCookie(
  setCookieHeader: string | string[] | undefined
): {
  header: string;
  token: string;
  cookiePair: string;
} {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const header =
    list.find((item) => item.startsWith(`${SESSION_COOKIE_NAME}=`)) ?? "";
  const firstPart = header.split(";")[0] ?? "";
  const token = firstPart.slice(`${SESSION_COOKIE_NAME}=`.length);
  return {
    header,
    token: decodeURIComponent(token),
    cookiePair: `${SESSION_COOKIE_NAME}=${token}`,
  };
}

/**
 * Mock relacional in-memory fiel ao schema completo do Catraca (accounts, sessions,
 * events, tickets, payment_charges), com row-level locks assíncronos por evento,
 * undo-log por transação, SAVEPOINT e FOR UPDATE SKIP LOCKED.
 * Usado automaticamente em `./scripts/gates.sh` quando o PostgreSQL do Docker não
 * está exposto diretamente em localhost:5432.
 */
export function createInMemoryCatracaDb() {
  const accounts = new Map<string, StoredAccount>([
    [
      "acc_orga",
      {
        id: "acc_orga",
        name: "Organizador A",
        email: "orga@catraca.test",
        password_hash: "senha-orga",
        role: "organizer",
      },
    ],
    [
      "acc_orgb",
      {
        id: "acc_orgb",
        name: "Organizador B",
        email: "orgb@catraca.test",
        password_hash: "senha-orgb",
        role: "organizer",
      },
    ],
    [
      "acc_part",
      {
        id: "acc_part",
        name: "Participante Seed",
        email: "part@catraca.test",
        password_hash: "senha-part",
        role: "participant",
      },
    ],
  ]);

  const sessions = new Map<string, StoredSession>();
  const events = new Map<string, StoredEvent>();
  const tickets = new Map<string, StoredTicket>();
  const charges = new Map<string, StoredCharge>();

  const eventMutex = new AsyncKeyedMutex();
  const lockedChargeIds = new Set<string>();

  async function acquireEventLock(
    eventId: string,
    txState?: TxState
  ): Promise<(() => void) | null> {
    if (txState?.active) {
      if (!txState.heldEventLocks.has(eventId)) {
        const release = await eventMutex.acquire(eventId);
        txState.heldEventLocks.set(eventId, release);
      }
      return null;
    }
    return eventMutex.acquire(eventId);
  }

  function releaseAllLocks(txState: TxState): void {
    for (const release of txState.heldEventLocks.values()) {
      release();
    }
    txState.heldEventLocks.clear();
    for (const chargeId of txState.heldChargeLocks) {
      lockedChargeIds.delete(chargeId);
    }
    txState.heldChargeLocks.clear();
  }

  function recordUndo(txState: TxState | undefined, fn: () => void): void {
    if (txState?.active) {
      txState.undoLog.push(fn);
    }
  }

  function replayUndoTo(txState: TxState, targetLength: number): void {
    while (txState.undoLog.length > targetLength) {
      const undo = txState.undoLog.pop();
      undo?.();
    }
  }

  const runQuery = async <T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = [],
    txState?: TxState
  ): Promise<QueryResult<T>> => {
    const sql = text.replace(/\s+/g, " ").trim();

    if (sql === "BEGIN") {
      if (txState) {
        txState.active = true;
        txState.undoLog = [];
        txState.savepoints.clear();
      }
      return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
    }

    if (sql.startsWith("SET TRANSACTION ")) {
      return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
    }

    if (sql === "COMMIT") {
      if (txState) {
        txState.active = false;
        txState.undoLog = [];
        txState.savepoints.clear();
        releaseAllLocks(txState);
      }
      return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
    }

    if (sql === "ROLLBACK") {
      if (txState) {
        replayUndoTo(txState, 0);
        txState.active = false;
        txState.savepoints.clear();
        releaseAllLocks(txState);
      }
      return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
    }

    if (sql.startsWith("SAVEPOINT ")) {
      const name = sql.slice("SAVEPOINT ".length).trim();
      if (txState?.active) {
        txState.savepoints.set(name, txState.undoLog.length);
      }
      return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
    }

    if (sql.startsWith("RELEASE SAVEPOINT ")) {
      const name = sql.slice("RELEASE SAVEPOINT ".length).trim();
      txState?.savepoints.delete(name);
      return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
    }

    if (sql.startsWith("ROLLBACK TO SAVEPOINT ")) {
      const name = sql.slice("ROLLBACK TO SAVEPOINT ".length).trim();
      if (txState?.active) {
        const idx = txState.savepoints.get(name) ?? 0;
        replayUndoTo(txState, idx);
      }
      return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
    }

    // --- ACCOUNTS & SESSIONS (F2) ---
    if (sql.startsWith("SELECT id FROM accounts WHERE LOWER(email) = $1")) {
      const target = String(params[0]).toLowerCase();
      const match = Array.from(accounts.values()).find(
        (a) => a.email.toLowerCase() === target
      );
      return {
        rows: (match ? [{ id: match.id }] : []) as unknown as T[],
        rowCount: match ? 1 : 0,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "SELECT id, name, email, password_hash, role FROM accounts WHERE LOWER(email) = $1"
      )
    ) {
      const target = String(params[0]).toLowerCase();
      const match = Array.from(accounts.values()).find(
        (a) => a.email.toLowerCase() === target
      );
      return {
        rows: (match ? [{ ...match }] : []) as unknown as T[],
        rowCount: match ? 1 : 0,
      } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT id, name, email, role FROM accounts WHERE id = $1")) {
      const match = accounts.get(String(params[0]));
      return {
        rows: (match
          ? [
              {
                id: match.id,
                name: match.name,
                email: match.email,
                role: match.role,
              },
            ]
          : []) as unknown as T[],
        rowCount: match ? 1 : 0,
      } as QueryResult<T>;
    }

    if (sql.startsWith("INSERT INTO accounts (id, name, email, password_hash, role)")) {
      const id = String(params[0]);
      const name = String(params[1]);
      const email = String(params[2]).toLowerCase();
      const password_hash = String(params[3]);

      const dup = Array.from(accounts.values()).find(
        (a) => a.email.toLowerCase() === email
      );
      if (dup) {
        throw makePgError("23505", "duplicate email", "accounts_email_key");
      }

      const row: StoredAccount = {
        id,
        name,
        email,
        password_hash,
        role: "participant",
      };
      accounts.set(id, row);
      recordUndo(txState, () => {
        accounts.delete(id);
      });
      return {
        rows: [{ id, name, email, role: "participant" }] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (sql.startsWith("INSERT INTO sessions (token, account_id, expires_at)")) {
      const token = String(params[0]);
      const account_id = String(params[1]);
      const expires_at = new Date(String(params[2]));
      sessions.set(token, { token, account_id, expires_at });
      recordUndo(txState, () => {
        sessions.delete(token);
      });
      return { rows: [] as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "SELECT a.id, a.name, a.email, a.role FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token = $1 AND s.expires_at > NOW()"
      )
    ) {
      const sess = sessions.get(String(params[0]));
      if (!sess || sess.expires_at.getTime() <= Date.now()) {
        return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
      }
      const acc = accounts.get(sess.account_id);
      if (!acc) {
        return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
      }
      return {
        rows: [
          { id: acc.id, name: acc.name, email: acc.email, role: acc.role },
        ] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (sql.startsWith("DELETE FROM sessions WHERE token = $1")) {
      const token = String(params[0]);
      const prev = sessions.get(token);
      const deleted = sessions.delete(token);
      if (prev) {
        recordUndo(txState, () => {
          sessions.set(token, prev);
        });
      }
      return { rows: [] as T[], rowCount: deleted ? 1 : 0 } as QueryResult<T>;
    }

    if (sql.startsWith("DELETE FROM accounts WHERE email = $1")) {
      const email = String(params[0]).toLowerCase();
      let count = 0;
      for (const [id, acc] of accounts.entries()) {
        if (acc.email.toLowerCase() === email) {
          accounts.delete(id);
          count += 1;
        }
      }
      return { rows: [] as T[], rowCount: count } as QueryResult<T>;
    }

    // --- EVENTS (F1) ---
    if (sql.startsWith("INSERT INTO events")) {
      const now = new Date();
      const row: StoredEvent = {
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
      recordUndo(txState, () => {
        events.delete(row.id);
      });
      return { rows: [{ ...row }] as unknown as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT * FROM events WHERE id = $1 FOR UPDATE")) {
      const eventId = String(params[0]);
      const tempRelease = await acquireEventLock(eventId, txState);
      try {
        const row = events.get(eventId);
        return {
          rows: (row ? [{ ...row }] : []) as unknown as T[],
          rowCount: row ? 1 : 0,
        } as QueryResult<T>;
      } finally {
        tempRelease?.();
      }
    }

    if (sql.startsWith("SELECT id, status, occupied_seats FROM events WHERE id = $1 FOR UPDATE")) {
      const eventId = String(params[0]);
      const tempRelease = await acquireEventLock(eventId, txState);
      try {
        const row = events.get(eventId);
        return {
          rows: (row
            ? [
                {
                  id: row.id,
                  status: row.status,
                  occupied_seats: row.occupied_seats,
                },
              ]
            : []) as unknown as T[],
          rowCount: row ? 1 : 0,
        } as QueryResult<T>;
      } finally {
        tempRelease?.();
      }
    }

    if (sql.startsWith("SELECT id, status, capacity, occupied_seats FROM events WHERE id = $1")) {
      const row = events.get(String(params[0]));
      return {
        rows: (row
          ? [
              {
                id: row.id,
                status: row.status,
                capacity: row.capacity,
                occupied_seats: row.occupied_seats,
              },
            ]
          : []) as unknown as T[],
        rowCount: row ? 1 : 0,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith("SELECT * FROM events WHERE id = $1") ||
      sql.startsWith("SELECT capacity, occupied_seats FROM events WHERE id = $1") ||
      sql.startsWith("SELECT occupied_seats FROM events WHERE id = $1")
    ) {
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

    // Atomic R07 UPDATE on events
    if (
      sql.startsWith(
        "UPDATE events SET occupied_seats = occupied_seats + 1, updated_at = NOW() WHERE id = $1 AND status = 'published' AND occupied_seats < capacity"
      )
    ) {
      const eventId = String(params[0]);
      const tempRelease = await acquireEventLock(eventId, txState);
      try {
        // Simula I/O assíncrono dentro do lock (como no PostgreSQL real)
        await Promise.resolve();
        const existing = events.get(eventId);
        if (
          !existing ||
          existing.status !== "published" ||
          existing.occupied_seats >= existing.capacity
        ) {
          return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
        }

        const prev = { ...existing };
        existing.occupied_seats += 1;
        existing.updated_at = new Date();
        recordUndo(txState, () => {
          events.set(eventId, prev);
        });

        return {
          rows: [
            {
              id: existing.id,
              name: existing.name,
              price_cents: existing.price_cents,
              capacity: existing.capacity,
              occupied_seats: existing.occupied_seats,
            },
          ] as unknown as T[],
          rowCount: 1,
        } as QueryResult<T>;
      } finally {
        tempRelease?.();
      }
    }

    if (
      sql.startsWith(
        "UPDATE events SET occupied_seats = GREATEST(0, occupied_seats - 1), updated_at = NOW() WHERE id = $1"
      )
    ) {
      const eventId = String(params[0]);
      const tempRelease = await acquireEventLock(eventId, txState);
      try {
        const existing = events.get(eventId);
        if (!existing) {
          return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
        }
        const prev = { ...existing };
        existing.occupied_seats = Math.max(0, existing.occupied_seats - 1);
        existing.updated_at = new Date();
        recordUndo(txState, () => {
          events.set(eventId, prev);
        });
        return { rows: [] as T[], rowCount: 1 } as QueryResult<T>;
      } finally {
        tempRelease?.();
      }
    }

    if (sql.startsWith("UPDATE events SET occupied_seats = 0, updated_at = NOW() WHERE id = $1")) {
      const eventId = String(params[0]);
      const tempRelease = await acquireEventLock(eventId, txState);
      try {
        const existing = events.get(eventId);
        if (!existing) {
          return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
        }
        const prev = { ...existing };
        existing.occupied_seats = 0;
        existing.updated_at = new Date();
        recordUndo(txState, () => {
          events.set(eventId, prev);
        });
        return { rows: [] as T[], rowCount: 1 } as QueryResult<T>;
      } finally {
        tempRelease?.();
      }
    }

    if (sql.startsWith("UPDATE events SET name = $2")) {
      const eventId = String(params[0]);
      const existing = events.get(eventId);
      if (!existing) {
        return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
      }
      const nextCapacity = Number(params[4]);
      if (nextCapacity < existing.occupied_seats) {
        throw makePgError(
          "23514",
          "violates check constraint chk_events_capacity_ge_occupied",
          "chk_events_capacity_ge_occupied"
        );
      }
      const prev = { ...existing };
      existing.name = String(params[1]);
      existing.starts_at = new Date(String(params[2]));
      existing.location = String(params[3]);
      existing.capacity = nextCapacity;
      existing.price_cents = Number(params[5]);
      existing.updated_at = new Date();
      recordUndo(txState, () => {
        events.set(eventId, prev);
      });
      return { rows: [{ ...existing }] as unknown as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE events SET status = 'published'")) {
      const eventId = String(params[0]);
      const existing = events.get(eventId);
      if (!existing) {
        return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
      }
      const prev = { ...existing };
      existing.status = "published";
      existing.updated_at = new Date();
      recordUndo(txState, () => {
        events.set(eventId, prev);
      });
      return { rows: [{ ...existing }] as unknown as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE events SET status = 'cancelled'")) {
      const eventId = String(params[0]);
      const existing = events.get(eventId);
      if (!existing) {
        return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
      }
      const prev = { ...existing };
      existing.status = "cancelled";
      existing.updated_at = new Date();
      recordUndo(txState, () => {
        events.set(eventId, prev);
      });
      return { rows: [{ ...existing }] as unknown as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (sql.startsWith("DELETE FROM events WHERE id = $1")) {
      const deleted = events.delete(String(params[0]));
      return { rows: [] as T[], rowCount: deleted ? 1 : 0 } as QueryResult<T>;
    }

    // --- TICKETS (F3) ---
    if (sql.startsWith("INSERT INTO tickets")) {
      const [
        id,
        event_id,
        participant_id,
        buyer_email,
        code,
        price_cents,
        channel,
        decide_at,
      ] = params as [
        string,
        string,
        string | null,
        string | null,
        string,
        number,
        TicketChannel,
        string | null,
      ];

      if (!events.has(event_id)) {
        throw makePgError("23503", "foreign key violation on event_id");
      }
      if (participant_id !== null && !accounts.has(participant_id)) {
        throw makePgError("23503", "foreign key violation on participant_id");
      }
      if (
        !(
          (channel === "web" && participant_id !== null) ||
          (channel === "partner_api" && participant_id === null)
        )
      ) {
        throw makePgError(
          "23514",
          "violates check constraint chk_tickets_channel_owner",
          "chk_tickets_channel_owner"
        );
      }
      if (Number(price_cents) <= 0) {
        throw makePgError("23514", "violates check constraint price_cents > 0");
      }
      for (const existing of tickets.values()) {
        if (existing.code === code) {
          throw makePgError(
            "23505",
            'duplicate key value violates unique constraint "tickets_code_key"',
            "tickets_code_key"
          );
        }
      }

      const now = new Date();
      const row: StoredTicket = {
        id,
        event_id,
        participant_id,
        buyer_email,
        code,
        status: "pending",
        price_cents: Number(price_cents),
        checked_in: false,
        channel,
        decide_at: decide_at ? new Date(decide_at) : null,
        resolved_at: null,
        created_at: now,
        updated_at: now,
      };
      tickets.set(id, row);
      recordUndo(txState, () => {
        tickets.delete(id);
      });
      return { rows: [{ ...row }] as unknown as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT event_id FROM tickets WHERE id = $1")) {
      const row = tickets.get(String(params[0]));
      return {
        rows: (row ? [{ event_id: row.event_id }] : []) as unknown as T[],
        rowCount: row ? 1 : 0,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "UPDATE tickets SET status = 'confirmed', resolved_at = $2, updated_at = NOW() WHERE id = $1 AND status = 'pending'"
      )
    ) {
      const row = tickets.get(String(params[0]));
      if (!row || row.status !== "pending") {
        return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
      }
      const prev = { ...row };
      row.status = "confirmed";
      row.resolved_at = new Date(String(params[1]));
      row.updated_at = new Date();
      recordUndo(txState, () => {
        tickets.set(row.id, prev);
      });
      return {
        rows: [
          { id: row.id, event_id: row.event_id, status: row.status },
        ] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "UPDATE tickets SET status = 'declined', resolved_at = $2, updated_at = NOW() WHERE id = $1 AND status = 'pending'"
      )
    ) {
      const row = tickets.get(String(params[0]));
      if (!row || row.status !== "pending") {
        return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
      }
      const prev = { ...row };
      row.status = "declined";
      row.resolved_at = new Date(String(params[1]));
      row.updated_at = new Date();
      recordUndo(txState, () => {
        tickets.set(row.id, prev);
      });
      return {
        rows: [
          { id: row.id, event_id: row.event_id, status: row.status },
        ] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "UPDATE tickets SET status = 'refunded', updated_at = NOW() WHERE event_id = $1 AND status = 'confirmed'"
      )
    ) {
      const eventId = String(params[0]);
      const updatedIds: Array<{ id: string }> = [];
      for (const row of tickets.values()) {
        if (row.event_id === eventId && row.status === "confirmed") {
          const prev = { ...row };
          row.status = "refunded";
          row.updated_at = new Date();
          recordUndo(txState, () => {
            tickets.set(row.id, prev);
          });
          updatedIds.push({ id: row.id });
        }
      }
      return {
        rows: updatedIds as unknown as T[],
        rowCount: updatedIds.length,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "UPDATE tickets SET status = 'cancelled', updated_at = NOW() WHERE event_id = $1 AND status = 'pending'"
      )
    ) {
      const eventId = String(params[0]);
      const updatedIds: Array<{ id: string }> = [];
      for (const row of tickets.values()) {
        if (row.event_id === eventId && row.status === "pending") {
          const prev = { ...row };
          row.status = "cancelled";
          row.updated_at = new Date();
          recordUndo(txState, () => {
            tickets.set(row.id, prev);
          });
          updatedIds.push({ id: row.id });
        }
      }
      return {
        rows: updatedIds as unknown as T[],
        rowCount: updatedIds.length,
      } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE tickets t SET checked_in = TRUE, updated_at = NOW() FROM events e")) {
      const ticketId = String(params[0]);
      const eventId = String(params[1]);
      const row = tickets.get(ticketId);
      const evt = events.get(eventId);
      if (
        !row ||
        !evt ||
        row.event_id !== eventId ||
        evt.status === "cancelled" ||
        row.status !== "confirmed" ||
        row.checked_in
      ) {
        return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
      }
      const prev = { ...row };
      row.checked_in = true;
      row.updated_at = new Date();
      recordUndo(txState, () => {
        tickets.set(row.id, prev);
      });
      return { rows: [{ ...row }] as unknown as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT * FROM tickets WHERE id = $1")) {
      const row = tickets.get(String(params[0]));
      return {
        rows: (row ? [{ ...row }] : []) as unknown as T[],
        rowCount: row ? 1 : 0,
      } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT * FROM tickets WHERE event_id = $1")) {
      const eventId = String(params[0]);
      const rows = Array.from(tickets.values())
        .filter((t) => t.event_id === eventId)
        .sort(
          (a, b) =>
            b.created_at.getTime() - a.created_at.getTime() ||
            b.id.localeCompare(a.id)
        )
        .map((t) => ({ ...t }));
      return { rows: rows as unknown as T[], rowCount: rows.length } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "SELECT t.id, t.event_id, t.participant_id, t.buyer_email, t.code"
      ) &&
      sql.includes("WHERE t.participant_id = $1")
    ) {
      const participantId = String(params[0]);
      const rows = Array.from(tickets.values())
        .filter((t) => t.participant_id === participantId)
        .sort(
          (a, b) =>
            b.created_at.getTime() - a.created_at.getTime() ||
            b.id.localeCompare(a.id)
        )
        .map((t) => {
          const evt = events.get(t.event_id)!;
          return {
            ...t,
            event_name: evt.name,
            event_starts_at: evt.starts_at,
            event_location: evt.location,
            event_status: evt.status,
          };
        });
      return { rows: rows as unknown as T[], rowCount: rows.length } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "SELECT t.id, t.event_id, t.participant_id, t.buyer_email, t.code"
      ) &&
      sql.includes("WHERE t.code = $1")
    ) {
      const code = String(params[0]);
      const row = Array.from(tickets.values()).find((t) => t.code === code);
      if (!row) {
        return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
      }
      const evt = events.get(row.event_id)!;
      return {
        rows: [
          {
            ...row,
            event_name: evt.name,
            event_starts_at: evt.starts_at,
            event_location: evt.location,
            event_status: evt.status,
          },
        ] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT e.status, e.capacity, COUNT(t.id)")) {
      const eventId = String(params[0]);
      const evt = events.get(eventId);
      if (!evt) {
        return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
      }
      let pendingCount = 0;
      let confirmedCount = 0;
      for (const t of tickets.values()) {
        if (t.event_id === eventId) {
          if (t.status === "pending") pendingCount += 1;
          if (t.status === "confirmed") confirmedCount += 1;
        }
      }
      return {
        rows: [
          {
            status: evt.status,
            capacity: evt.capacity,
            pending_count: pendingCount,
            confirmed_count: confirmedCount,
          },
        ] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT COUNT(*) FILTER (WHERE status = 'confirmed')")) {
      const eventId = String(params[0]);
      let confirmedCount = 0;
      let pendingCount = 0;
      let checkedInCount = 0;
      let declinedCount = 0;
      let cancelledCount = 0;
      let refundedCount = 0;
      let revenueCents = 0;
      for (const t of tickets.values()) {
        if (t.event_id !== eventId) continue;
        if (t.status === "confirmed") {
          confirmedCount += 1;
          revenueCents += t.price_cents;
          if (t.checked_in) checkedInCount += 1;
        } else if (t.status === "pending") {
          pendingCount += 1;
        } else if (t.status === "declined") {
          declinedCount += 1;
        } else if (t.status === "cancelled") {
          cancelledCount += 1;
        } else if (t.status === "refunded") {
          refundedCount += 1;
        }
      }
      return {
        rows: [
          {
            confirmed_count: confirmedCount,
            pending_count: pendingCount,
            checked_in_count: checkedInCount,
            declined_count: declinedCount,
            cancelled_count: cancelledCount,
            refunded_count: refundedCount,
            revenue_cents: String(revenueCents),
          },
        ] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE tickets SET status = $2, updated_at = NOW() WHERE id = $1")) {
      const row = tickets.get(String(params[0]));
      if (!row) {
        return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
      }
      const prev = { ...row };
      row.status = String(params[1]) as TicketStatus;
      row.updated_at = new Date();
      recordUndo(txState, () => {
        tickets.set(row.id, prev);
      });
      return { rows: [{ ...row }] as unknown as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (sql.startsWith("DELETE FROM tickets WHERE event_id = $1")) {
      const eventId = String(params[0]);
      let deleted = 0;
      for (const [id, t] of tickets.entries()) {
        if (t.event_id === eventId) {
          tickets.delete(id);
          deleted += 1;
        }
      }
      return { rows: [] as T[], rowCount: deleted } as QueryResult<T>;
    }

    // --- PAYMENT CHARGES (F4) ---
    if (sql.startsWith("INSERT INTO payment_charges")) {
      const [id, referenceId, cardLast4, plannedDecision, delayMs] = params as [
        string,
        string,
        string,
        "approved" | "declined",
        number,
      ];
      for (const existing of charges.values()) {
        if (existing.reference_id === referenceId) {
          throw makePgError(
            "23505",
            'duplicate key value violates unique constraint "payment_charges_reference_id_key"',
            "payment_charges_reference_id_key"
          );
        }
      }
      const now = new Date();
      const decideAt = new Date(now.getTime() + Number(delayMs));
      const row: StoredCharge = {
        id,
        reference_id: referenceId,
        card_last4: cardLast4,
        planned_decision: plannedDecision,
        status: "pending",
        decide_at: decideAt,
        resolved_at: null,
        callback_delivered_at: null,
        created_at: now,
      };
      charges.set(id, row);
      recordUndo(txState, () => {
        charges.delete(id);
      });
      return {
        rows: [
          {
            id: row.id,
            reference_id: row.reference_id,
            card_last4: row.card_last4,
            status: row.status,
            decide_at: row.decide_at,
            created_at: row.created_at,
          },
        ] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE payment_charges SET status = planned_decision")) {
      const cutoff = params.length > 0 ? new Date(params[0] as Date) : new Date();
      const now = new Date();
      const updated: Array<Record<string, unknown>> = [];

      const candidates = Array.from(charges.values())
        .filter(
          (r) =>
            r.status === "pending" &&
            r.decide_at.getTime() <= cutoff.getTime() &&
            !lockedChargeIds.has(r.id)
        )
        .sort((a, b) => a.decide_at.getTime() - b.decide_at.getTime());

      for (const row of candidates) {
        row.status = row.planned_decision;
        row.resolved_at = now;
        updated.push({
          id: row.id,
          reference_id: row.reference_id,
          status: row.status,
          decide_at: row.decide_at,
          resolved_at: row.resolved_at,
        });
      }

      return {
        rows: updated as unknown as T[],
        rowCount: updated.length,
      } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT EXISTS ( SELECT 1 FROM payment_charges")) {
      const hasPending = Array.from(charges.values()).some(
        (r) => r.status !== "pending" && r.callback_delivered_at === null
      );
      return {
        rows: [{ has_pending: hasPending }] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "SELECT id, reference_id, status, resolved_at FROM payment_charges"
      )
    ) {
      const excluded =
        params.length > 0 && Array.isArray(params[0])
          ? new Set(params[0] as string[])
          : new Set<string>();

      const candidates = Array.from(charges.values())
        .filter(
          (r) =>
            r.status !== "pending" &&
            r.callback_delivered_at === null &&
            !excluded.has(r.id) &&
            !lockedChargeIds.has(r.id)
        )
        .sort((a, b) => {
          const tDiff =
            (a.resolved_at?.getTime() ?? 0) - (b.resolved_at?.getTime() ?? 0);
          return tDiff !== 0 ? tDiff : a.id.localeCompare(b.id);
        });

      const chosen = candidates[0];
      if (!chosen) {
        return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
      }

      if (txState?.active) {
        lockedChargeIds.add(chosen.id);
        txState.heldChargeLocks.add(chosen.id);
      }

      return {
        rows: [
          {
            id: chosen.id,
            reference_id: chosen.reference_id,
            status: chosen.status,
            resolved_at: chosen.resolved_at,
          },
        ] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "UPDATE payment_charges SET callback_delivered_at = NOW() WHERE id = $1"
      )
    ) {
      const target = charges.get(String(params[0]));
      if (target) {
        const prev = { ...target };
        target.callback_delivered_at = new Date();
        recordUndo(txState, () => {
          charges.set(target.id, prev);
        });
      }
      return { rows: [] as T[], rowCount: target ? 1 : 0 } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "SELECT id, reference_id, card_last4, status, decide_at, resolved_at, created_at FROM payment_charges WHERE reference_id = $1"
      )
    ) {
      const target = Array.from(charges.values()).find(
        (r) => r.reference_id === String(params[0])
      );
      return {
        rows: (target ? [{ ...target }] : []) as unknown as T[],
        rowCount: target ? 1 : 0,
      } as QueryResult<T>;
    }

    if (sql.startsWith("DELETE FROM payment_charges WHERE reference_id = ANY($1::text[])")) {
      const refs = new Set(params[0] as string[]);
      let deleted = 0;
      for (const [id, c] of charges.entries()) {
        if (refs.has(c.reference_id)) {
          charges.delete(id);
          deleted += 1;
        }
      }
      return { rows: [] as T[], rowCount: deleted } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT count(*)::int AS c FROM payment_charges")) {
      return {
        rows: [{ c: charges.size }] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    throw new Error(`Query não suportada pelo mock Catraca in-memory: ${sql}`);
  };

  const connect = async (): Promise<PoolClient> => {
    const txState: TxState = {
      active: false,
      heldEventLocks: new Map(),
      heldChargeLocks: new Set(),
      undoLog: [],
      savepoints: new Map(),
    };

    return {
      query: <T extends QueryResultRow = QueryResultRow>(
        text: string,
        params?: unknown[]
      ) => runQuery<T>(text, params, txState),
      release: () => {
        releaseAllLocks(txState);
      },
    } as unknown as PoolClient;
  };

  const withTransaction = async <T>(
    fn: (client: PoolClient) => Promise<T>
  ): Promise<T> => {
    const client = await connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  };

  const fakePool = {
    query: <T extends QueryResultRow = QueryResultRow>(
      text: string,
      params?: unknown[]
    ) => runQuery<T>(text, params),
    connect,
    end: async () => undefined,
  } as unknown as Pool;

  return {
    pool: fakePool,
    query: <T extends QueryResultRow = QueryResultRow>(
      text: string,
      params?: unknown[]
    ) => runQuery<T>(text, params),
    withTransaction,
    tables: { accounts, sessions, events, tickets, charges },
  };
}
