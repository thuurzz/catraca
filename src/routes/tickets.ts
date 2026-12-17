import { FastifyInstance } from "fastify";
import { requireParticipant } from "../middleware/auth";
import { wantsJson } from "../middleware/organizerContext";
import { listPublishedEvents } from "../services/events";
import {
  listParticipantTickets,
  PurchaseDomainError,
  purchaseTicket,
  TICKET_STATUS_LABELS,
} from "../services/tickets";
import { renderPublicShowcase } from "../views/events";
import { renderErrorPage } from "../views/layout";
import { renderMyTicketsPage } from "../views/tickets";

interface PurchaseParams {
  eventId: string;
}

interface PurchaseBody {
  cardNumber?: unknown;
}

const DB_UNAVAILABLE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ECONNRESET",
  "ENETUNREACH",
  "EPIPE",
  "EAI_AGAIN",
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08007",
  "08P01",
  "28000",
  "28P01",
  "3D000",
  "42P01",
  "57P01",
  "57P02",
  "57P03",
]);

function isDbUnavailableError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) {
    return false;
  }

  if ("code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && DB_UNAVAILABLE_CODES.has(code)) {
      return true;
    }
  }

  if (err instanceof AggregateError && Array.isArray(err.errors)) {
    return err.errors.some((inner) => isDbUnavailableError(inner));
  }

  if ("errors" in err && Array.isArray((err as { errors?: unknown }).errors)) {
    const innerErrors = (err as { errors: unknown[] }).errors;
    if (innerErrors.some((inner) => isDbUnavailableError(inner))) {
      return true;
    }
  }

  if (err instanceof Error) {
    const msg = err.message;
    if (
      msg.includes("ECONNREFUSED") ||
      msg.includes("Connection terminated") ||
      msg.includes("Cannot use a pool after calling end") ||
      msg.includes("timeout exceeded when trying to connect")
    ) {
      return true;
    }
  }

  return false;
}

const inFlightResolutions = new WeakMap<FastifyInstance, Promise<void>>();

export async function tryResolveDueCharges(
  app: FastifyInstance
): Promise<void> {
  if (!app.gateway) {
    return;
  }

  const existing = inFlightResolutions.get(app);
  if (existing) {
    await existing;
    return;
  }

  const run = (async () => {
    try {
      await app.gateway.resolveDueCharges();
    } catch (err) {
      if (isDbUnavailableError(err)) {
        app.log.debug(
          { err },
          "Resolução preguiçosa do gateway ignorada: PostgreSQL indisponível no ambiente atual."
        );
        return;
      }
      throw err;
    } finally {
      inFlightResolutions.delete(app);
    }
  })();

  inFlightResolutions.set(app, run);
  await run;
}

export async function ticketRoutes(app: FastifyInstance): Promise<void> {
  // Compra de exatamente 1 ingresso na vitrine (R06, R07)
  app.post<{ Params: PurchaseParams }>(
    "/events/:eventId/purchase",
    { preHandler: requireParticipant },
    async (request, reply) => {
      const { eventId } = request.params;
      const body = (request.body ?? {}) as PurchaseBody;
      const participant = request.auth.user!;

      try {
        const { ticket } = await purchaseTicket(
          {
            channel: "web",
            eventId,
            participantId: participant.id,
            cardNumber: body.cardNumber,
          },
          app.gateway
        );

        if (wantsJson(request)) {
          return reply.code(202).send({
            ticketId: ticket.id,
            code: ticket.code,
            eventId: ticket.eventId,
            status: ticket.status,
            priceCents: ticket.priceCents,
            checkedIn: ticket.checkedIn,
          });
        }

        return reply.redirect("/my-tickets", 303);
      } catch (err) {
        if (err instanceof PurchaseDomainError) {
          if (wantsJson(request)) {
            const payload: Record<string, unknown> = {
              error: err.code,
              message: err.message,
            };
            if (err.reason) {
              payload.reason = err.reason;
            }
            return reply.code(err.statusCode).send(payload);
          }

          if (err.code === "event_not_available") {
            return reply
              .code(404)
              .type("text/html; charset=utf-8")
              .send(
                renderErrorPage(
                  "Evento indisponível",
                  err.message,
                  404,
                  request.auth
                )
              );
          }

          const events = await listPublishedEvents();
          return reply
            .code(err.statusCode)
            .type("text/html; charset=utf-8")
            .send(
              renderPublicShowcase(events, request.auth, {
                eventId,
                error: err.message,
                cardNumber:
                  typeof body.cardNumber === "string" ? body.cardNumber : "",
              })
            );
        }

        throw err;
      }
    }
  );

  // Página "Meus ingressos" (R09, CF-12): escopada exclusivamente ao participante autenticado
  app.get(
    "/my-tickets",
    { preHandler: requireParticipant },
    async (request, reply) => {
      await tryResolveDueCharges(app);
      const participant = request.auth.user!;
      const tickets = await listParticipantTickets(participant.id);

      if (wantsJson(request)) {
        return reply.code(200).send({
          tickets: tickets.map((ticket) => ({
            ticketId: ticket.id,
            eventId: ticket.eventId,
            eventName: ticket.eventName,
            code: ticket.code,
            status: ticket.status,
            statusLabel: TICKET_STATUS_LABELS[ticket.status],
            priceCents: ticket.priceCents,
            checkedIn: ticket.checkedIn,
            channel: ticket.channel,
            createdAt: ticket.createdAt,
          })),
        });
      }

      return reply
        .code(200)
        .type("text/html; charset=utf-8")
        .send(renderMyTicketsPage(tickets, request.auth));
    }
  );
}
