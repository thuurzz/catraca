import { FastifyError, FastifyInstance } from "fastify";
import { requirePartnerApiKey } from "../middleware/partnerAuth";
import { listPublishedEvents } from "../services/events";
import {
  getTicketById,
  PurchaseDomainError,
  purchaseTicket,
} from "../services/tickets";
import { tryResolveDueCharges } from "./tickets";

interface PartnerPurchaseParams {
  eventId: string;
}

interface PartnerTicketParams {
  ticketId: string;
}

const INVALID_REQUEST_ERROR_CODES = new Set([
  "FST_ERR_CTP_INVALID_JSON_BODY",
  "FST_ERR_CTP_EMPTY_JSON_BODY",
  "FST_ERR_CTP_INVALID_MEDIA_TYPE",
  "FST_ERR_VALIDATION",
]);

function isInvalidRequestFastifyError(error: FastifyError): boolean {
  if (
    typeof error.code === "string" &&
    INVALID_REQUEST_ERROR_CODES.has(error.code)
  ) {
    return true;
  }
  return error.statusCode === 400 || error.statusCode === 415;
}

function hasJsonContentType(rawContentType: string | undefined): boolean {
  if (typeof rawContentType !== "string") {
    return false;
  }
  const mediaType = rawContentType.split(";")[0].trim().toLowerCase();
  return mediaType === "application/json";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Plugin Fastify encapsulado para a API de Parceiros (F8 — contrato fixo).
 * O encapsulamento isola o hook `onRequest` (X-Api-Key) e o `setErrorHandler`
 * exclusivamente para as 3 rotas `/api/partner/*`.
 */
export async function partnerRoutes(app: FastifyInstance): Promise<void> {
  app.addHook("onRequest", requirePartnerApiKey);

  app.setErrorHandler((error: FastifyError, _request, reply) => {
    if (isInvalidRequestFastifyError(error)) {
      return reply.code(422).send({ error: "invalid_request" });
    }
    return reply.send(error);
  });

  // Rota 1 — Listagem de eventos à venda (publicados, não cancelados)
  app.get("/api/partner/events", async (_request, reply) => {
    await tryResolveDueCharges(app);
    const events = await listPublishedEvents();

    const payload = events.map((event) => ({
      id: event.id,
      name: event.name,
      startsAt: event.startsAt,
      priceCents: event.priceCents,
      availableSeats: event.availableSeats,
    }));

    return reply.code(200).send(payload);
  });

  // Rota 2 — Compra de 1 ingresso via API de Parceiros (202 imediato)
  app.post<{ Params: PartnerPurchaseParams }>(
    "/api/partner/events/:eventId/purchases",
    async (request, reply) => {
      if (!hasJsonContentType(request.headers["content-type"])) {
        return reply.code(422).send({ error: "invalid_request" });
      }

      const body = request.body;
      if (!isPlainObject(body)) {
        return reply.code(422).send({ error: "invalid_request" });
      }

      try {
        const { ticket } = await purchaseTicket(
          {
            channel: "partner_api",
            eventId: request.params.eventId,
            buyerEmail: body.buyerEmail,
            cardNumber: body.cardNumber,
          },
          app.gateway
        );

        return reply.code(202).send({
          ticketId: ticket.id,
          code: ticket.code,
          status: ticket.status,
        });
      } catch (err) {
        if (err instanceof PurchaseDomainError) {
          return reply.code(err.statusCode).send({ error: err.code });
        }
        throw err;
      }
    }
  );

  // Rota 3 — Consulta de ingresso de qualquer canal de venda
  app.get<{ Params: PartnerTicketParams }>(
    "/api/partner/tickets/:ticketId",
    async (request, reply) => {
      await tryResolveDueCharges(app);
      const ticket = await getTicketById(request.params.ticketId);

      if (!ticket) {
        return reply.code(404).send({ error: "ticket_not_found" });
      }

      return reply.code(200).send({
        ticketId: ticket.id,
        code: ticket.code,
        eventId: ticket.eventId,
        status: ticket.status,
        checkedIn: ticket.checkedIn,
      });
    }
  );
}
