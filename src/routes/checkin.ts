import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  requireOrganizerContext,
  wantsJson,
} from "../middleware/organizerContext";
import { performCheckIn } from "../services/checkin";
import { EventDomainError } from "../services/events";
import { renderEventManagePage } from "../views/events";
import { renderErrorPage } from "../views/layout";
import { tryResolveDueCharges } from "./tickets";

interface CheckInParams {
  id: string;
}

interface CheckInBody {
  code?: unknown;
}

function sendAccessOrNotFoundError(
  request: FastifyRequest,
  reply: FastifyReply,
  err: EventDomainError
) {
  if (wantsJson(request)) {
    return reply.code(err.statusCode).send({
      error: err.code,
      message: err.message,
    });
  }

  const title =
    err.statusCode === 404 ? "Evento não encontrado" : "Acesso negado";
  const message =
    err.statusCode === 404
      ? "O evento solicitado não foi encontrado."
      : "Você não tem permissão para acessar este evento.";

  return reply
    .code(err.statusCode)
    .type("text/html; charset=utf-8")
    .send(renderErrorPage(title, message, err.statusCode, request.auth));
}

export async function checkinRoutes(app: FastifyInstance): Promise<void> {
  // Check-in de ingressos na página de gestão do evento (R04, R10, R13)
  app.post<{ Params: CheckInParams }>(
    "/organizer/events/:id/check-in",
    { preHandler: requireOrganizerContext },
    async (request, reply) => {
      const organizer = request.organizer!;
      const { id } = request.params;
      const body = (request.body ?? {}) as CheckInBody;

      try {
        await tryResolveDueCharges(app);
        const result = await performCheckIn({
          eventId: id,
          organizerId: organizer.id,
          code: body.code,
        });

        if (wantsJson(request)) {
          return reply.code(200).send({
            allowed: result.allowed,
            outcome: result.outcome,
            message: result.message,
            code: result.code,
            ticket: result.ticket,
          });
        }

        return reply
          .code(200)
          .type("text/html; charset=utf-8")
          .send(
            renderEventManagePage(result.event, {
              auth: request.auth,
              checkInResult: {
                outcome: result.outcome,
                allowed: result.allowed,
                message: result.message,
                code: result.code,
              },
            })
          );
      } catch (err) {
        if (err instanceof EventDomainError) {
          return sendAccessOrNotFoundError(request, reply, err);
        }
        throw err;
      }
    }
  );
}
