import { FastifyReply, FastifyRequest } from "fastify";
import * as db from "../db/pool";
import { renderErrorPage } from "../views/layout";

export interface OrganizerAccount {
  id: string;
  name: string;
  email: string;
  role: "organizer" | "participant";
}

export interface TransversalAuthContext {
  role: "visitor" | "participant" | "organizer";
  user: OrganizerAccount | null;
  sessionToken?: string | null;
}

declare module "fastify" {
  interface FastifyRequest {
    account?: OrganizerAccount | null;
    auth?: TransversalAuthContext;
    organizer?: OrganizerAccount;
  }
}

export function wantsJson(request: FastifyRequest): boolean {
  const accept = request.headers.accept ?? "";
  const contentType = request.headers["content-type"] ?? "";
  return (
    accept.includes("application/json") ||
    contentType.includes("application/json")
  );
}

function sendUnauthorized(request: FastifyRequest, reply: FastifyReply) {
  if (wantsJson(request)) {
    return reply.code(401).send({
      error: "unauthorized",
      message: "Autenticação de organizador obrigatória.",
    });
  }
  return reply
    .code(401)
    .type("text/html; charset=utf-8")
    .send(
      renderErrorPage(
        "Acesso não autorizado",
        "É necessário estar autenticado como organizador para acessar esta página.",
        401
      )
    );
}

function sendForbidden(request: FastifyRequest, reply: FastifyReply) {
  if (wantsJson(request)) {
    return reply.code(403).send({
      error: "forbidden",
      message: "Acesso negado.",
    });
  }
  return reply
    .code(403)
    .type("text/html; charset=utf-8")
    .send(
      renderErrorPage(
        "Acesso negado",
        "Você não tem permissão para acessar este recurso.",
        403
      )
    );
}

/**
 * Resolve o organizador da requisição respeitando a fronteira transversal com F2 (R13):
 * - Com F2 integrada: prioriza `request.account` (ou `request.auth`) preenchido pela sessão.
 * - Antes da integração de F2 (Wave 0): aceita o header `X-Organizer-Id` validado contra
 *   `accounts` exigindo `role = 'organizer'`.
 */
export async function requireOrganizerContext(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  // 1. Sessão F2 via request.account (contrato spec F1 §5.2)
  if (request.account !== undefined) {
    if (request.account === null) {
      await sendUnauthorized(request, reply);
      return;
    }
    if (request.account.role !== "organizer") {
      await sendForbidden(request, reply);
      return;
    }
    request.organizer = request.account;
    return;
  }

  // 2. Sessão F2 via request.auth (compatibilidade com spec F2 §2.4)
  if (request.auth !== undefined) {
    if (request.auth.role === "visitor" || !request.auth.user) {
      await sendUnauthorized(request, reply);
      return;
    }
    if (request.auth.role !== "organizer" || request.auth.user.role !== "organizer") {
      await sendForbidden(request, reply);
      return;
    }
    request.organizer = request.auth.user;
    return;
  }

  // 3. Fallback Wave 0 (antes da integração de F2): header X-Organizer-Id
  const rawHeader = request.headers["x-organizer-id"];
  const organizerId =
    typeof rawHeader === "string"
      ? rawHeader.trim()
      : Array.isArray(rawHeader) && rawHeader.length > 0
        ? rawHeader[0].trim()
        : "";

  if (organizerId.length === 0) {
    await sendUnauthorized(request, reply);
    return;
  }

  const result = await db.query<OrganizerAccount>(
    `SELECT id, name, email, role FROM accounts WHERE id = $1`,
    [organizerId]
  );

  if (result.rows.length === 0 || result.rows[0].role !== "organizer") {
    await sendForbidden(request, reply);
    return;
  }

  request.organizer = result.rows[0];
}
