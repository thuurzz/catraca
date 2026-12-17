import { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  requireOrganizerContext,
  wantsJson,
} from "../middleware/organizerContext";
import { cancelPublishedEvent } from "../services/cancellation";
import {
  createEvent,
  EventDomainError,
  EventRawInput,
  getOrganizerEventById,
  listOrganizerEvents,
  listPublishedEvents,
  publishEvent,
  updateEvent,
} from "../services/events";
import { getEventPanel, getOrganizerEventWithPanel } from "../services/panel";
import {
  EventFormValues,
  renderEventManagePage,
  renderNewEventPage,
  renderOrganizerEventsList,
  renderPublicShowcase,
} from "../views/events";
import { renderErrorPage } from "../views/layout";
import { tryResolveDueCharges } from "./tickets";

interface EventIdParams {
  id: string;
}

function asString(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    return String(value);
  }
  return "";
}

function extractFormValues(body: EventRawInput): EventFormValues {
  return {
    name: asString(body.name),
    startsAt: asString(body.startsAt),
    location: asString(body.location),
    capacity: asString(body.capacity),
    price: asString(body.price ?? body.priceCents),
  };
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

  const title = err.statusCode === 404 ? "Evento não encontrado" : "Acesso negado";
  const message =
    err.statusCode === 404
      ? "O evento solicitado não foi encontrado."
      : "Você não tem permissão para acessar este evento.";

  return reply
    .code(err.statusCode)
    .type("text/html; charset=utf-8")
    .send(renderErrorPage(title, message, err.statusCode, request.auth));
}

export async function eventRoutes(app: FastifyInstance): Promise<void> {
  // Vitrine pública (R02): lista exclusivamente eventos publicados
  app.get("/", async (request, reply) => {
    await tryResolveDueCharges(app);
    const events = await listPublishedEvents();

    if (wantsJson(request)) {
      return reply.code(200).send({ events });
    }

    return reply
      .code(200)
      .type("text/html; charset=utf-8")
      .send(renderPublicShowcase(events, request.auth));
  });

  // Área do organizador: listagem exclusiva dos próprios eventos (R13)
  app.get(
    "/organizer/events",
    { preHandler: requireOrganizerContext },
    async (request, reply) => {
      const organizer = request.organizer!;
      const events = await listOrganizerEvents(organizer.id);

      if (wantsJson(request)) {
        return reply.code(200).send({ events });
      }

      return reply
        .code(200)
        .type("text/html; charset=utf-8")
        .send(renderOrganizerEventsList(events, organizer.name, request.auth));
    }
  );

  // Formulário HTML de criação de evento
  app.get(
    "/organizer/events/new",
    { preHandler: requireOrganizerContext },
    async (request, reply) => {
      return reply
        .code(200)
        .type("text/html; charset=utf-8")
        .send(renderNewEventPage({ auth: request.auth }));
    }
  );

  // Criação de evento (sempre nasce em draft — R01, R02)
  app.post(
    "/organizer/events",
    { preHandler: requireOrganizerContext },
    async (request, reply) => {
      const organizer = request.organizer!;
      const body = ((request.body ?? {}) as EventRawInput);

      try {
        const event = await createEvent(organizer.id, body);
        const manageUrl = `/organizer/events/${event.id}`;

        if (wantsJson(request)) {
          return reply.code(201).send({ event, manageUrl });
        }

        return reply.redirect(manageUrl, 303);
      } catch (err) {
        if (err instanceof EventDomainError) {
          if (wantsJson(request)) {
            return reply.code(err.statusCode).send({
              error: err.code,
              messages: err.messages,
            });
          }

          return reply
            .code(err.statusCode)
            .type("text/html; charset=utf-8")
            .send(
              renderNewEventPage({
                values: extractFormValues(body),
                errors: err.messages,
                auth: request.auth,
              })
            );
        }
        throw err;
      }
    }
  );

  // Página de gestão com URL própria do evento (R04, R13)
  app.get<{ Params: EventIdParams }>(
    "/organizer/events/:id",
    { preHandler: requireOrganizerContext },
    async (request, reply) => {
      const organizer = request.organizer!;
      const { id } = request.params;

      try {
        await tryResolveDueCharges(app);
        const { event, panel } = await getOrganizerEventWithPanel(
          id,
          organizer.id
        );
        const manageUrl = `/organizer/events/${event.id}`;

        if (wantsJson(request)) {
          return reply.code(200).send({ event, manageUrl, panel });
        }

        return reply
          .code(200)
          .type("text/html; charset=utf-8")
          .send(renderEventManagePage(event, { auth: request.auth, panel }));
      } catch (err) {
        if (err instanceof EventDomainError) {
          return sendAccessOrNotFoundError(request, reply, err);
        }
        throw err;
      }
    }
  );

  // Handler compartilhado de edição (POST /edit e PATCH /:id — R01, R03, R13)
  const handleEditEvent = async (
    request: FastifyRequest<{ Params: EventIdParams }>,
    reply: FastifyReply
  ) => {
    const organizer = request.organizer!;
    const { id } = request.params;
    const body = ((request.body ?? {}) as EventRawInput);

    try {
      const event = await updateEvent(id, organizer.id, body);

      if (wantsJson(request)) {
        return reply.code(200).send({ event });
      }

      return reply.redirect(`/organizer/events/${event.id}`, 303);
    } catch (err) {
      if (err instanceof EventDomainError) {
        if (err.statusCode === 403 || err.statusCode === 404) {
          return sendAccessOrNotFoundError(request, reply, err);
        }

        if (wantsJson(request)) {
          if (err.statusCode === 422) {
            return reply.code(422).send({
              error: err.code,
              messages: err.messages,
            });
          }
          return reply.code(err.statusCode).send({
            error: err.code,
            message: err.message,
          });
        }

        const event = await getOrganizerEventById(id, organizer.id);
        const panel = await getEventPanel(event);
        if (err.statusCode === 422) {
          return reply
            .code(422)
            .type("text/html; charset=utf-8")
            .send(
              renderEventManagePage(event, {
                editValues: extractFormValues(body),
                errors: err.messages,
                auth: request.auth,
                panel,
              })
            );
        }

        return reply
          .code(err.statusCode)
          .type("text/html; charset=utf-8")
          .send(
            renderEventManagePage(event, {
              actionError: err.message,
              auth: request.auth,
              panel,
            })
          );
      }
      throw err;
    }
  };

  app.post<{ Params: EventIdParams }>(
    "/organizer/events/:id/edit",
    { preHandler: requireOrganizerContext },
    handleEditEvent
  );

  app.patch<{ Params: EventIdParams }>(
    "/organizer/events/:id",
    { preHandler: requireOrganizerContext },
    handleEditEvent
  );

  // Publicação do evento (draft -> published — R02, R04, R13)
  app.post<{ Params: EventIdParams }>(
    "/organizer/events/:id/publish",
    { preHandler: requireOrganizerContext },
    async (request, reply) => {
      const organizer = request.organizer!;
      const { id } = request.params;

      try {
        const event = await publishEvent(id, organizer.id);

        if (wantsJson(request)) {
          return reply.code(200).send({ event });
        }

        return reply.redirect(`/organizer/events/${event.id}`, 303);
      } catch (err) {
        if (err instanceof EventDomainError) {
          if (err.statusCode === 403 || err.statusCode === 404) {
            return sendAccessOrNotFoundError(request, reply, err);
          }

          if (wantsJson(request)) {
            return reply.code(err.statusCode).send({
              error: err.code,
              message: err.message,
            });
          }

          const event = await getOrganizerEventById(id, organizer.id);
          const panel = await getEventPanel(event);
          return reply
            .code(err.statusCode)
            .type("text/html; charset=utf-8")
            .send(
              renderEventManagePage(event, {
                actionError: err.message,
                auth: request.auth,
                panel,
              })
            );
        }
        throw err;
      }
    }
  );

  // Cancelamento irreversível do evento (published -> cancelled — R04, R11, R13)
  app.post<{ Params: EventIdParams }>(
    "/organizer/events/:id/cancel",
    { preHandler: requireOrganizerContext },
    async (request, reply) => {
      const organizer = request.organizer!;
      const { id } = request.params;

      try {
        await tryResolveDueCharges(app);
        const result = await cancelPublishedEvent(id, organizer.id);

        if (wantsJson(request)) {
          return reply.code(200).send({
            event: result.event,
            cancelledTickets: result.cancelledTickets,
            refundedTickets: result.refundedTickets,
          });
        }

        return reply.redirect(`/organizer/events/${result.event.id}`, 303);
      } catch (err) {
        if (err instanceof EventDomainError) {
          if (err.statusCode === 403 || err.statusCode === 404) {
            return sendAccessOrNotFoundError(request, reply, err);
          }

          if (wantsJson(request)) {
            return reply.code(err.statusCode).send({
              error: err.code,
              message: err.message,
            });
          }

          const event = await getOrganizerEventById(id, organizer.id);
          const panel = await getEventPanel(event);
          return reply
            .code(err.statusCode)
            .type("text/html; charset=utf-8")
            .send(
              renderEventManagePage(event, {
                actionError: err.message,
                auth: request.auth,
                panel,
              })
            );
        }
        throw err;
      }
    }
  );
}
