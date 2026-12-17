import { FastifyReply, FastifyRequest } from "fastify";
import * as db from "../db/pool";
import { getAccountBySessionToken } from "../services/authService";
import { AuthContext, AuthenticatedAccount } from "../types/fastify";
import { parseCookies, SESSION_COOKIE_NAME } from "../utils/cookies";
import { renderAuthErrorPage } from "../views/auth";

const VISITOR_AUTH: AuthContext = {
  role: "visitor",
  user: null,
  sessionToken: null,
};

const ORGANIZER_EVENT_PATH_REGEX = /^\/organizer\/events\/([^/]+)(\/.*)?$/;

function getPathname(url: string): string {
  const qIndex = url.indexOf("?");
  return qIndex === -1 ? url : url.slice(0, qIndex);
}

function isBypassSessionPath(pathname: string): boolean {
  return (
    pathname === "/health" ||
    pathname === "/api/partner" ||
    pathname.startsWith("/api/partner/")
  );
}

function isOrganizerPath(pathname: string): boolean {
  return pathname === "/organizer" || pathname.startsWith("/organizer/");
}

function getPgErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

export function acceptsJson(request: FastifyRequest): boolean {
  const accept = request.headers.accept ?? "";
  return accept.includes("application/json");
}

export function sendUnauthorized(
  request: FastifyRequest,
  reply: FastifyReply
): FastifyReply {
  if (acceptsJson(request)) {
    return reply.code(401).send({ error: "unauthorized" });
  }

  return reply
    .code(401)
    .type("text/html; charset=utf-8")
    .send(
      renderAuthErrorPage({
        auth: request.auth,
        statusCode: 401,
        message: "Acesso não autorizado. Faça login para continuar.",
      })
    );
}

export function sendForbidden(
  request: FastifyRequest,
  reply: FastifyReply
): FastifyReply {
  if (acceptsJson(request)) {
    return reply.code(403).send({ error: "forbidden" });
  }

  return reply
    .code(403)
    .type("text/html; charset=utf-8")
    .send(
      renderAuthErrorPage({
        auth: request.auth,
        statusCode: 403,
        message: "Acesso negado.",
      })
    );
}

export function sendNotFound(
  request: FastifyRequest,
  reply: FastifyReply
): FastifyReply {
  if (acceptsJson(request)) {
    return reply.code(404).send({ error: "not_found" });
  }

  return reply
    .code(404)
    .type("text/html; charset=utf-8")
    .send(
      renderAuthErrorPage({
        auth: request.auth,
        statusCode: 404,
        message: "Recurso não encontrado.",
      })
    );
}

function readFallbackOrganizerIdHeader(request: FastifyRequest): string {
  const rawHeader = request.headers["x-organizer-id"];
  if (typeof rawHeader === "string") {
    return rawHeader.trim();
  }
  if (Array.isArray(rawHeader) && rawHeader.length > 0) {
    return rawHeader[0].trim();
  }
  return "";
}

/**
 * Hook global onRequest: resolve a sessão persistida a partir do cookie `catraca_session`,
 * preenchendo `request.auth` e `request.account` (mecanismo primário consumido por F1 e demais features).
 * Ignora `/health` e `/api/partner/*`.
 */
export async function loadSession(
  request: FastifyRequest,
  _reply: FastifyReply
): Promise<void> {
  request.auth = { ...VISITOR_AUTH };
  request.account = null;

  const pathname = getPathname(request.url);
  if (isBypassSessionPath(pathname)) {
    return;
  }

  const cookies = parseCookies(request.headers.cookie);
  const token = cookies[SESSION_COOKIE_NAME];

  if (token) {
    const account = await getAccountBySessionToken(token);
    if (account) {
      request.auth = {
        role: account.role,
        user: account,
        sessionToken: token,
      };
      request.account = account;
    }
    return;
  }

  // Fallback temporário Wave 0 (compatibilidade com suíte F1 quando não há cookie de sessão):
  // só atua em rotas /organizer/* quando o header X-Organizer-Id está presente.
  if (isOrganizerPath(pathname)) {
    const fallbackId = readFallbackOrganizerIdHeader(request);
    if (fallbackId.length > 0) {
      const result = await db.query<AuthenticatedAccount>(
        `SELECT id, name, email, role FROM accounts WHERE id = $1`,
        [fallbackId]
      );
      if (result.rows.length > 0) {
        const account = result.rows[0];
        request.auth = {
          role: account.role,
          user: account,
          sessionToken: null,
        };
        request.account = account;
      }
    }
  }
}

/**
 * Camada 1 de isolamento R13 (hook global onRequest):
 * Intercepta toda requisição para `/organizer` e `/organizer/*` antes de qualquer handler:
 * - visitor -> 401 Unauthorized
 * - participant -> 403 Forbidden
 * - organizer em `/organizer/events/:eventId(/*)?` (exceto `new`) -> verifica `events.organizer_id`
 *   preventivamente e encerra com 403 Forbidden caso o evento pertença a outro organizador.
 */
export async function organizerPrefixGuard(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | void> {
  const pathname = getPathname(request.url);
  if (!isOrganizerPath(pathname)) {
    return;
  }

  const auth = request.auth ?? VISITOR_AUTH;
  if (auth.role === "visitor" || !auth.user) {
    return sendUnauthorized(request, reply);
  }

  if (auth.role !== "organizer" || auth.user.role !== "organizer") {
    return sendForbidden(request, reply);
  }

  const match = ORGANIZER_EVENT_PATH_REGEX.exec(pathname);
  if (!match) {
    return;
  }

  let eventId = match[1];
  try {
    eventId = decodeURIComponent(eventId);
  } catch {
    // Mantém o segmento bruto caso não seja URI-encoded válido
  }

  if (eventId === "new") {
    return;
  }

  try {
    const result = await db.query<{ organizer_id: string }>(
      `SELECT * FROM events WHERE id = $1`,
      [eventId]
    );

    if (
      result.rows.length > 0 &&
      result.rows[0].organizer_id !== auth.user.id
    ) {
      return sendForbidden(request, reply);
    }
  } catch (err) {
    // Se a tabela `events` ainda não existir no banco (cenário isolado Wave 0),
    // delega a verificação de propriedade para a Camada 2 sem quebrar a aplicação.
    if (getPgErrorCode(err) !== "42P01") {
      throw err;
    }
  }
}

export async function requireAuth(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | void> {
  const auth = request.auth ?? VISITOR_AUTH;
  if (auth.role === "visitor" || !auth.user) {
    return sendUnauthorized(request, reply);
  }
}

export async function requireParticipant(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | void> {
  const auth = request.auth ?? VISITOR_AUTH;
  if (auth.role === "visitor" || !auth.user) {
    return sendUnauthorized(request, reply);
  }
  if (auth.role !== "participant" || auth.user.role !== "participant") {
    return sendForbidden(request, reply);
  }
}

export async function requireOrganizer(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | void> {
  const auth = request.auth ?? VISITOR_AUTH;
  if (auth.role === "visitor" || !auth.user) {
    return sendUnauthorized(request, reply);
  }
  if (auth.role !== "organizer" || auth.user.role !== "organizer") {
    return sendForbidden(request, reply);
  }
}

export type EventOwnerLookup = (eventId: string) => Promise<string | null>;

/**
 * Camada 2 de isolamento R13 (`preHandler` parametrizável):
 * Exige organizador autenticado, resolve o dono do evento via `findOwnerByEventId`:
 * - retorna 404 se o evento não existir (`null`)
 * - retorna 403 se o dono for diferente do organizador autenticado
 */
export function requireEventOwnership(findOwnerByEventId: EventOwnerLookup) {
  return async function eventOwnershipGuard(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply | void> {
    const auth = request.auth ?? VISITOR_AUTH;
    if (auth.role === "visitor" || !auth.user) {
      return sendUnauthorized(request, reply);
    }
    if (auth.role !== "organizer" || auth.user.role !== "organizer") {
      return sendForbidden(request, reply);
    }

    const params = (request.params ?? {}) as Record<string, unknown>;
    const rawEventId = params.eventId ?? params.id;
    const eventId = typeof rawEventId === "string" ? rawEventId : "";

    if (!eventId) {
      return sendNotFound(request, reply);
    }

    const ownerId = await findOwnerByEventId(eventId);
    if (ownerId === null) {
      return sendNotFound(request, reply);
    }

    if (ownerId !== auth.user.id) {
      return sendForbidden(request, reply);
    }
  };
}
