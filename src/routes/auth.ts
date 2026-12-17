import { FastifyInstance } from "fastify";
import { acceptsJson } from "../middleware/auth";
import {
  authenticate,
  AuthServiceError,
  registerParticipant,
  revokeSession,
} from "../services/authService";
import {
  parseCookies,
  serializeClearSessionCookie,
  serializeSessionCookie,
  SESSION_COOKIE_NAME,
} from "../utils/cookies";
import { renderLoginPage, renderRegisterPage } from "../views/auth";

interface AuthBody {
  name?: unknown;
  email?: unknown;
  password?: unknown;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  app.get("/register", async (request, reply) => {
    if (request.auth.role === "organizer") {
      return reply.redirect("/organizer/events", 302);
    }
    if (request.auth.role === "participant") {
      return reply.redirect("/", 302);
    }

    return reply
      .code(200)
      .type("text/html; charset=utf-8")
      .send(renderRegisterPage({ auth: request.auth }));
  });

  app.post("/register", async (request, reply) => {
    const body = (request.body ?? {}) as AuthBody;

    try {
      // Ignora intencionalmente qualquer campo `role` enviado no corpo — sempre grava 'participant'.
      const { account, sessionToken } = await registerParticipant({
        name: body.name,
        email: body.email,
        password: body.password,
      });

      reply.header("Set-Cookie", serializeSessionCookie(sessionToken));

      if (acceptsJson(request)) {
        return reply.code(201).send({
          authenticated: true,
          role: account.role,
          user: account,
        });
      }

      return reply.redirect("/", 302);
    } catch (err) {
      if (err instanceof AuthServiceError) {
        if (acceptsJson(request)) {
          return reply.code(err.statusCode).send({
            error: err.code,
            message: err.message,
          });
        }

        return reply
          .code(err.statusCode)
          .type("text/html; charset=utf-8")
          .send(
            renderRegisterPage({
              auth: request.auth,
              error: err.message,
              name: asString(body.name),
              email: asString(body.email),
            })
          );
      }
      throw err;
    }
  });

  app.get("/login", async (request, reply) => {
    if (request.auth.role === "organizer") {
      return reply.redirect("/organizer/events", 302);
    }
    if (request.auth.role === "participant") {
      return reply.redirect("/", 302);
    }

    return reply
      .code(200)
      .type("text/html; charset=utf-8")
      .send(renderLoginPage({ auth: request.auth }));
  });

  app.post("/login", async (request, reply) => {
    const body = (request.body ?? {}) as AuthBody;

    try {
      const { account, sessionToken } = await authenticate({
        email: body.email,
        password: body.password,
      });

      reply.header("Set-Cookie", serializeSessionCookie(sessionToken));

      if (acceptsJson(request)) {
        return reply.code(200).send({
          authenticated: true,
          role: account.role,
          user: account,
        });
      }

      const destination =
        account.role === "organizer" ? "/organizer/events" : "/";
      return reply.redirect(destination, 302);
    } catch (err) {
      if (err instanceof AuthServiceError) {
        if (acceptsJson(request)) {
          return reply.code(err.statusCode).send({
            error: err.code,
            message: err.message,
          });
        }

        return reply
          .code(err.statusCode)
          .type("text/html; charset=utf-8")
          .send(
            renderLoginPage({
              auth: request.auth,
              error: err.message,
              email: asString(body.email),
            })
          );
      }
      throw err;
    }
  });

  app.post("/logout", async (request, reply) => {
    const token =
      request.auth.sessionToken ??
      parseCookies(request.headers.cookie)[SESSION_COOKIE_NAME];

    if (token) {
      await revokeSession(token);
    }

    reply.header("Set-Cookie", serializeClearSessionCookie());

    if (acceptsJson(request)) {
      return reply.code(200).send({
        authenticated: false,
        role: "visitor",
        user: null,
      });
    }

    return reply.redirect("/", 302);
  });

  app.get("/auth/me", async (request, reply) => {
    const user = request.auth.user
      ? {
          id: request.auth.user.id,
          name: request.auth.user.name,
          email: request.auth.user.email,
          role: request.auth.user.role,
        }
      : null;

    return reply.code(200).send({
      authenticated: user !== null,
      role: request.auth.role,
      user,
    });
  });
}
