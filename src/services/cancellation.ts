import * as db from "../db/pool";
import { cancelEvent, EventRecord } from "./events";
import { cancelEventTickets } from "./tickets";

export interface CancelEventResult {
  event: EventRecord;
  cancelledTickets: number;
  refundedTickets: number;
}

export async function cancelPublishedEvent(
  eventId: string,
  organizerId: string
): Promise<CancelEventResult> {
  return db.withTransaction(async (client) => {
    const cancelledEvent = await cancelEvent(eventId, organizerId, client);
    const { cancelledCount, refundedCount } = await cancelEventTickets(
      eventId,
      client
    );

    return {
      event: {
        ...cancelledEvent,
        occupiedSeats: 0,
        availableSeats: 0,
      },
      cancelledTickets: cancelledCount,
      refundedTickets: refundedCount,
    };
  });
}
