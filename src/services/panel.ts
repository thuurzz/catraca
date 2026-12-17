import type { PoolClient } from "pg";
import * as db from "../db/pool";
import {
  EventRecord,
  formatPriceCents,
  getOrganizerEventById,
} from "./events";
import {
  computeSeatSummary,
  EventTicketStats,
  getEventTicketStats,
} from "./tickets";

export interface EventPanelMetrics {
  confirmed: number;
  pending: number;
  checkIns: number;
  availableSeats: number;
  revenueCents: number;
  revenueFormatted: string;
  refunded: number;
}

export interface OrganizerEventWithPanel {
  event: EventRecord;
  panel: EventPanelMetrics;
}

export function buildEventPanel(
  event: Pick<EventRecord, "status" | "capacity">,
  stats: EventTicketStats
): EventPanelMetrics {
  const seatSummary = computeSeatSummary({
    status: event.status,
    capacity: event.capacity,
    pendingCount: stats.pendingCount,
    confirmedCount: stats.confirmedCount,
  });

  return {
    confirmed: stats.confirmedCount,
    pending: stats.pendingCount,
    checkIns: stats.checkedInCount,
    availableSeats: seatSummary.availableSeats,
    revenueCents: stats.revenueCents,
    revenueFormatted: formatPriceCents(stats.revenueCents),
    refunded: stats.refundedCount,
  };
}

export async function getEventPanel(
  event: Pick<EventRecord, "id" | "status" | "capacity">,
  client?: PoolClient
): Promise<EventPanelMetrics> {
  const stats = await getEventTicketStats(event.id, client);
  return buildEventPanel(event, stats);
}

export async function getOrganizerEventWithPanel(
  eventId: string,
  organizerId: string
): Promise<OrganizerEventWithPanel> {
  return db.withTransaction(async (client) => {
    await client.query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"
    );
    const event = await getOrganizerEventById(eventId, organizerId, client);
    const stats = await getEventTicketStats(event.id, client);
    const panel = buildEventPanel(event, stats);
    const occupiedSeats =
      event.status === "cancelled"
        ? 0
        : stats.pendingCount + stats.confirmedCount;

    return {
      event: {
        ...event,
        occupiedSeats,
        availableSeats: panel.availableSeats,
      },
      panel,
    };
  });
}
