import { PoolClient, QueryResult, QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app";
import * as db from "../src/db/pool";
import {
  requireAuth,
  requireEventOwnership,
  requireOrganizer,
  requireParticipant,
} from "../src/middleware/auth";
import {
  assertEventOwnership,
  AuthServiceError,
  normalizeEmail,
  validateEmail,
  verifyPassword,
} from "../src/services/authService";
import {
  parseCookies,
  serializeClearSessionCookie,
  serializeSessionCookie,
  SESSION_COOKIE_NAME,
} from "../src/utils/cookies";
import { renderRegisterPage } from "../src/views/auth";
import { renderLayout } from "../src/views/layout";

const FUTURE_DATE =
  new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 19) +
  "Z";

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
  status: "draft" | "published" | "cancelled";
  occupied_seats: number;
  created_at: Date;
  updated_at: Date;
}

function createInMemoryAuthDbMock() {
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

  const executeQuery = async <T extends QueryResultRow = QueryResultRow>(
    text: string,
    params: unknown[] = []
  ): Promise<QueryResult<T>> => {
    const sql = text.replace(/\s+/g, " ").trim();

    if (sql.startsWith("SET TRANSACTION ")) {
      return { rows: [] as T[], rowCount: 0 } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT COUNT(*) FILTER (WHERE status = 'confirmed')")) {
      return {
        rows: [
          {
            confirmed_count: 0,
            pending_count: 0,
            checked_in_count: 0,
            declined_count: 0,
            cancelled_count: 0,
            refunded_count: 0,
            revenue_cents: "0",
          },
        ] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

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
        const err = new Error("duplicate key") as Error & { code?: string };
        err.code = "23505";
        throw err;
      }

      const row: StoredAccount = {
        id,
        name,
        email,
        password_hash,
        role: "participant",
      };
      accounts.set(id, row);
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
      return { rows: [] as unknown as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (
      sql.startsWith(
        "SELECT a.id, a.name, a.email, a.role FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token = $1 AND s.expires_at > NOW()"
      )
    ) {
      const token = String(params[0]);
      const sess = sessions.get(token);
      if (!sess || sess.expires_at.getTime() <= Date.now()) {
        return { rows: [] as unknown as T[], rowCount: 0 } as QueryResult<T>;
      }
      const acc = accounts.get(sess.account_id);
      if (!acc) {
        return { rows: [] as unknown as T[], rowCount: 0 } as QueryResult<T>;
      }
      return {
        rows: [
          { id: acc.id, name: acc.name, email: acc.email, role: acc.role },
        ] as unknown as T[],
        rowCount: 1,
      } as QueryResult<T>;
    }

    if (sql.startsWith("DELETE FROM sessions WHERE token = $1")) {
      const deleted = sessions.delete(String(params[0]));
      return { rows: [] as unknown as T[], rowCount: deleted ? 1 : 0 } as QueryResult<T>;
    }

    if (sql.startsWith("UPDATE sessions SET expires_at = $2 WHERE token = $1")) {
      const sess = sessions.get(String(params[0]));
      if (sess) {
        sess.expires_at = new Date(String(params[1]));
      }
      return { rows: [] as unknown as T[], rowCount: sess ? 1 : 0 } as QueryResult<T>;
    }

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
      return { rows: [{ ...row }] as unknown as T[], rowCount: 1 } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT * FROM events WHERE id = $1")) {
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
        .map((e) => ({ ...e }));
      return { rows: rows as unknown as T[], rowCount: rows.length } as QueryResult<T>;
    }

    if (sql.startsWith("SELECT * FROM events WHERE status = 'published'")) {
      const rows = Array.from(events.values())
        .filter((e) => e.status === "published")
        .map((e) => ({ ...e }));
      return { rows: rows as unknown as T[], rowCount: rows.length } as QueryResult<T>;
    }

    if (sql.startsWith("DELETE FROM events WHERE id = $1")) {
      const deleted = events.delete(String(params[0]));
      return { rows: [] as unknown as T[], rowCount: deleted ? 1 : 0 } as QueryResult<T>;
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
      return { rows: [] as unknown as T[], rowCount: count } as QueryResult<T>;
    }

    throw new Error(`Query não suportada pelo mock F2: ${sql}`);
  };

  return {
    query: executeQuery,
    withTransaction: async <T>(fn: (client: PoolClient) => Promise<T>): Promise<T> => {
      const fakeClient = {
        query: executeQuery,
      } as unknown as PoolClient;
      return fn(fakeClient);
    },
  };
}

async function isRealAuthDbAvailable(): Promise<boolean> {
  try {
    const acc = await db.query(
      "SELECT id FROM accounts WHERE id IN ('acc_orga', 'acc_orgb', 'acc_part')"
    );
    await db.query("SELECT token FROM sessions LIMIT 1");
    await db.query("SELECT id FROM events LIMIT 1");
    return acc.rows.length === 3;
  } catch {
    return false;
  }
}

function extractSessionCookie(setCookieHeader: string | string[] | undefined): {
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

describe("F2 — Utilitários puros de cookies, senha, ownership e views SSR", () => {
  it("parseCookies e serializadores geram e lêem catraca_session com flags corretos", () => {
    const setCookie = serializeSessionCookie("abc123token");
    expect(setCookie).toContain("catraca_session=abc123token");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Max-Age=86400");

    const clearCookie = serializeClearSessionCookie();
    expect(clearCookie).toContain("catraca_session=;");
    expect(clearCookie).toContain("HttpOnly");
    expect(clearCookie).toContain("Max-Age=0");

    expect(parseCookies("foo=1; catraca_session=abc123token; bar=a=b")).toEqual({
      foo: "1",
      catraca_session: "abc123token",
      bar: "a=b",
    });
    expect(parseCookies(undefined)).toEqual({});
  });

  it("normalizeEmail, validateEmail e verifyPassword validam e comparam corretamente", () => {
    expect(normalizeEmail("  Ana@Test.COM  ")).toBe("ana@test.com");
    expect(validateEmail("ana@test.com")).toBe(true);
    expect(validateEmail("invalido")).toBe(false);
    expect(validateEmail("sem@dominio")).toBe(false);

    expect(verifyPassword("senha-orga", "senha-orga")).toBe(true);
    expect(verifyPassword("senha-orgb", "senha-orga")).toBe(false);
    expect(verifyPassword("curta", "senha-orga")).toBe(false);
  });

  it("assertEventOwnership bloqueia visitante (401), participante e outro organizador (403)", () => {
    expect(() => assertEventOwnership(null, "acc_orga")).toThrow(AuthServiceError);
    try {
      assertEventOwnership(null, "acc_orga");
    } catch (err) {
      expect((err as AuthServiceError).statusCode).toBe(401);
    }

    expect(() =>
      assertEventOwnership(
        { id: "acc_part", name: "P", email: "p@t.test", role: "participant" },
        "acc_orga"
      )
    ).toThrow(AuthServiceError);

    expect(() =>
      assertEventOwnership(
        { id: "acc_orgb", name: "B", email: "b@t.test", role: "organizer" },
        "acc_orga"
      )
    ).toThrow(AuthServiceError);

    expect(() =>
      assertEventOwnership(
        { id: "acc_orga", name: "A", email: "a@t.test", role: "organizer" },
        "acc_orga"
      )
    ).not.toThrow();
  });

  it("views SSR escapam XSS e formulário de cadastro não oferece escolha de papel organizador", () => {
    const regHtml = renderRegisterPage({
      name: `<script>alert(1)</script>`,
      email: "x@test.com",
    });
    expect(regHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(regHtml).not.toContain("<script>alert(1)</script>");
    expect(regHtml).not.toContain('name="role"');
    expect(regHtml.toLowerCase()).not.toContain("organizador");

    const participantNav = renderLayout({
      title: "Home",
      auth: {
        role: "participant",
        user: {
          id: "acc_p",
          name: `Maria <b>VIP</b>`,
          email: "m@test.com",
          role: "participant",
        },
        sessionToken: "tok",
      },
      body: "<p>oi</p>",
    });
    expect(participantNav).toContain("Maria &lt;b&gt;VIP&lt;/b&gt;");
    expect(participantNav).toContain("/my-tickets");
    expect(participantNav).toContain('action="/logout"');
    expect(participantNav).not.toContain("/organizer/events");

    const orgNav = renderLayout({
      title: "Home",
      auth: {
        role: "organizer",
        user: {
          id: "acc_orga",
          name: "Organizador A",
          email: "orga@catraca.test",
          role: "organizer",
        },
        sessionToken: "tok",
      },
      body: "<p>oi</p>",
    });
    expect(orgNav).toContain("/organizer/events");
    expect(orgNav).toContain("Organizador A");
  });
});

describe("F2 — Fluxos HTTP de Contas, Sessão e Isolamento R13 (F2-CA01..F2-CA05, CF-11)", () => {
  const app = buildApp({ logger: false });
  const createdEventIds: string[] = [];
  const createdEmails: string[] = [];
  let useRealDb = false;

  const ownerMap = new Map<string, string>([
    ["evt_sim_a", "acc_orga"],
    ["evt_sim_b", "acc_orgb"],
  ]);

  beforeAll(async () => {
    // Rotas auxiliares para provar os middlewares explícitos (Camada 2) e não-regressão de /api/partner/*
    app.get(
      "/test-only/participant-area",
      { preHandler: requireParticipant },
      async (request) => ({
        ok: true,
        participantId: request.auth.user?.id,
      })
    );

    app.get(
      "/test-only/auth-area",
      { preHandler: requireAuth },
      async (request) => ({
        ok: true,
        userId: request.auth.user?.id,
      })
    );

    app.get<{ Params: { eventId: string } }>(
      "/test-only/ownership/:eventId",
      {
        preHandler: [
          requireOrganizer,
          requireEventOwnership(async (eventId) => ownerMap.get(eventId) ?? null),
        ],
      },
      async (request) => ({
        ok: true,
        eventId: request.params.eventId,
        owner: request.auth.user?.id,
      })
    );

    app.get("/api/partner/ping", async () => ({ partnerBypass: true }));

    useRealDb = await isRealAuthDbAvailable();
    if (!useRealDb) {
      const mock = createInMemoryAuthDbMock();
      vi.spyOn(db, "query").mockImplementation(mock.query);
      vi.spyOn(db, "withTransaction").mockImplementation(mock.withTransaction);
    }
  });

  afterAll(async () => {
    if (useRealDb) {
      for (const eventId of createdEventIds) {
        await db.query("DELETE FROM events WHERE id = $1", [eventId]);
      }
      for (const email of createdEmails) {
        await db.query("DELETE FROM accounts WHERE email = $1", [email]);
      }
      await db.closePool();
    } else {
      vi.restoreAllMocks();
    }
    await app.close();
  });

  it("F2-CA01: contas fixas da seed (2 organizadores + 1 participante) fazem login e retornam sessão válida", async () => {
    const accounts = [
      {
        email: "orga@catraca.test",
        password: "senha-orga",
        expectedId: "acc_orga",
        expectedRole: "organizer",
      },
      {
        email: "orgb@catraca.test",
        password: "senha-orgb",
        expectedId: "acc_orgb",
        expectedRole: "organizer",
      },
      {
        email: "part@catraca.test",
        password: "senha-part",
        expectedId: "acc_part",
        expectedRole: "participant",
      },
    ];

    for (const acc of accounts) {
      const loginRes = await app.inject({
        method: "POST",
        url: "/login",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        payload: { email: acc.email, password: acc.password },
      });

      expect(loginRes.statusCode).toBe(200);
      const { header, cookiePair, token } = extractSessionCookie(
        loginRes.headers["set-cookie"]
      );
      expect(header).toContain("HttpOnly");
      expect(token.length).toBeGreaterThanOrEqual(32);

      const meRes = await app.inject({
        method: "GET",
        url: "/auth/me",
        headers: { cookie: cookiePair },
      });

      expect(meRes.statusCode).toBe(200);
      const meBody = meRes.json();
      expect(meBody.authenticated).toBe(true);
      expect(meBody.role).toBe(acc.expectedRole);
      expect(meBody.user.id).toBe(acc.expectedId);
      expect(meBody.user.email).toBe(acc.email);
      expect(meBody.user.password_hash).toBeUndefined();
    }
  });

  it("F2-CA02: cadastro de participante, validações, e-mail duplicado, anti-escalação, login e logout com revogação real", async () => {
    // 1. Página GET /register acessível a visitante, sem opção de organizador
    const regPage = await app.inject({ method: "GET", url: "/register" });
    expect(regPage.statusCode).toBe(200);
    expect(regPage.body).toContain('name="name"');
    expect(regPage.body).toContain('name="email"');
    expect(regPage.body).toContain('name="password"');
    expect(regPage.body).not.toContain('name="role"');

    // 2. Validações (422)
    for (const bad of [
      { name: "   ", email: "ok@catraca.test", password: "senha" },
      { name: "Maria", email: "nao-e-email", password: "senha" },
      { name: "Maria", email: "ok@catraca.test", password: "123" },
    ]) {
      const res = await app.inject({
        method: "POST",
        url: "/register",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        payload: bad,
      });
      expect(res.statusCode).toBe(422);
      expect(res.json().error).toBe("validation_error");
    }

    // 3. Cadastro via formulário HTML -> 302 para / com Set-Cookie
    const uniqueEmail = `maria.${Date.now()}@catraca.test`;
    createdEmails.push(uniqueEmail);

    const registerRes = await app.inject({
      method: "POST",
      url: "/register",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams({
        name: "Maria Participante",
        email: uniqueEmail,
        password: "minha-senha",
      }).toString(),
    });
    expect(registerRes.statusCode).toBe(302);
    expect(registerRes.headers.location).toBe("/");
    const { cookiePair: newCookie, token: oldToken } = extractSessionCookie(
      registerRes.headers["set-cookie"]
    );
    expect(oldToken.length).toBeGreaterThanOrEqual(32);

    // 4. Navegação autenticada (/auth/me e /)
    const meRes = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: newCookie },
    });
    expect(meRes.statusCode).toBe(200);
    expect(meRes.json()).toMatchObject({
      authenticated: true,
      role: "participant",
      user: {
        name: "Maria Participante",
        email: uniqueEmail,
        role: "participant",
      },
    });
    expect(meRes.json().user.password_hash).toBeUndefined();

    const homeAuth = await app.inject({
      method: "GET",
      url: "/",
      headers: { cookie: newCookie },
    });
    expect(homeAuth.statusCode).toBe(200);
    expect(homeAuth.body).toContain("Maria Participante");
    expect(homeAuth.body).toContain('action="/logout"');

    // 5. E-mail duplicado case-insensitive -> 409
    const dupRes = await app.inject({
      method: "POST",
      url: "/register",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Outro",
        email: uniqueEmail.toUpperCase(),
        password: "outra-senha",
      },
    });
    expect(dupRes.statusCode).toBe(409);
    expect(dupRes.json().error).toBe("email_already_exists");

    // 6. Anti-escalação de privilégio: role: "organizer" é ignorado -> grava "participant"
    const escEmail = `tentativa.${Date.now()}@catraca.test`;
    createdEmails.push(escEmail);
    const escRes = await app.inject({
      method: "POST",
      url: "/register",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Tentativa Org",
        email: escEmail,
        password: "senha123",
        role: "organizer",
      },
    });
    expect(escRes.statusCode).toBe(201);
    expect(escRes.json().role).toBe("participant");
    expect(escRes.json().user.role).toBe("participant");

    // Rotas hipotéticas de cadastro de organizador nunca retornam 200
    const hyp1 = await app.inject({ method: "GET", url: "/organizer/register" });
    expect(hyp1.statusCode).toBe(401);
    const hyp2 = await app.inject({ method: "GET", url: "/register/organizer" });
    expect(hyp2.statusCode).toBe(404);

    // 7. Logout limpa cookie (Max-Age=0) e revoga sessão no banco
    const logoutRes = await app.inject({
      method: "POST",
      url: "/logout",
      headers: { cookie: newCookie },
    });
    expect(logoutRes.statusCode).toBe(302);
    expect(logoutRes.headers.location).toBe("/");
    expect(String(logoutRes.headers["set-cookie"])).toContain("Max-Age=0");

    // Reutilizar o token antigo não autentica mais
    const afterLogoutMe = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: `${SESSION_COOKIE_NAME}=${oldToken}` },
    });
    expect(afterLogoutMe.statusCode).toBe(200);
    expect(afterLogoutMe.json()).toEqual({
      authenticated: false,
      role: "visitor",
      user: null,
    });

    // 8. Login com senha errada -> 401 genérico; login com senha certa -> 200
    const badLogin = await app.inject({
      method: "POST",
      url: "/login",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { email: uniqueEmail, password: "senha-errada" },
    });
    expect(badLogin.statusCode).toBe(401);
    expect(badLogin.json().message).toBe("E-mail ou senha inválidos");

    const goodLogin = await app.inject({
      method: "POST",
      url: "/login",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: { email: uniqueEmail.toUpperCase(), password: "minha-senha" },
    });
    expect(goodLogin.statusCode).toBe(200);
    expect(goodLogin.json().role).toBe("participant");

    // 9. Sessão expirada é tratada como visitor
    const { token: expToken, cookiePair: expCookie } = extractSessionCookie(
      goodLogin.headers["set-cookie"]
    );
    await db.query("UPDATE sessions SET expires_at = $2 WHERE token = $1", [
      expToken,
      new Date(Date.now() - 60_000).toISOString(),
    ]);
    const expiredMe = await app.inject({
      method: "GET",
      url: "/auth/me",
      headers: { cookie: expCookie },
    });
    expect(expiredMe.json()).toEqual({
      authenticated: false,
      role: "visitor",
      user: null,
    });
  });

  it("F2-CA03, F2-CA04, F2-CA05 e CF-11: isolamento completo entre visitante, participante, Organizador A e Organizador B via sessão real", async () => {
    // Login real de Organizador A, Organizador B e Participante
    const loginOrgA = await app.inject({
      method: "POST",
      url: "/login",
      headers: { "content-type": "application/json", accept: "application/json" },
      payload: { email: "orga@catraca.test", password: "senha-orga" },
    });
    const cookieOrgA = extractSessionCookie(loginOrgA.headers["set-cookie"]).cookiePair;

    const loginOrgB = await app.inject({
      method: "POST",
      url: "/login",
      headers: { "content-type": "application/json", accept: "application/json" },
      payload: { email: "orgb@catraca.test", password: "senha-orgb" },
    });
    const cookieOrgB = extractSessionCookie(loginOrgB.headers["set-cookie"]).cookiePair;

    const loginPart = await app.inject({
      method: "POST",
      url: "/login",
      headers: { "content-type": "application/json", accept: "application/json" },
      payload: { email: "part@catraca.test", password: "senha-part" },
    });
    const cookiePart = extractSessionCookie(loginPart.headers["set-cookie"]).cookiePair;

    // Integração real F1 <-> F2: Organizador A cria evento usando APENAS o cookie de sessão
    const createA = await app.inject({
      method: "POST",
      url: "/organizer/events",
      headers: {
        cookie: cookieOrgA,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Show Exclusivo Org A",
        startsAt: FUTURE_DATE,
        location: "Porão Secreto A",
        capacity: 15,
        priceCents: 12000,
      },
    });
    expect(createA.statusCode).toBe(201);
    const eventIdA: string = createA.json().event.id;
    createdEventIds.push(eventIdA);

    // Organizador B cria seu próprio evento usando APENAS o cookie de sessão
    const createB = await app.inject({
      method: "POST",
      url: "/organizer/events",
      headers: {
        cookie: cookieOrgB,
        "content-type": "application/json",
        accept: "application/json",
      },
      payload: {
        name: "Meetup Exclusivo Org B",
        startsAt: FUTURE_DATE,
        location: "Sala B",
        capacity: 25,
        priceCents: 5000,
      },
    });
    expect(createB.statusCode).toBe(201);
    const eventIdB: string = createB.json().event.id;
    createdEventIds.push(eventIdB);

    // F2-CA03: Visitante acessa vitrine pública (200), mas recebe 401 em toda a área de organizador sem vazar dados
    const publicRes = await app.inject({ method: "GET", url: "/" });
    expect(publicRes.statusCode).toBe(200);

    const organizerTargets: Array<{ method: "GET" | "POST" | "PATCH"; url: string }> = [
      { method: "GET", url: "/organizer/events" },
      { method: "GET", url: `/organizer/events/${eventIdA}` },
      { method: "POST", url: `/organizer/events/${eventIdA}/edit` },
      { method: "PATCH", url: `/organizer/events/${eventIdA}` },
      { method: "POST", url: `/organizer/events/${eventIdA}/publish` },
      { method: "POST", url: `/organizer/events/${eventIdA}/cancel` },
      { method: "POST", url: `/organizer/events/${eventIdA}/checkin` },
    ];

    for (const target of organizerTargets) {
      const res = await app.inject({
        method: target.method,
        url: target.url,
      });
      expect(res.statusCode).toBe(401);
      expect(res.body).not.toContain("Show Exclusivo Org A");
      expect(res.body).not.toContain("Porão Secreto A");
      expect(res.body).not.toContain(eventIdA);
    }

    // F2-CA04: Participante autenticado recebe 403 em toda a área de organizador sem vazar dados
    // (mesmo tentando forjar X-Organizer-Id junto com o cookie de sessão!)
    for (const target of organizerTargets) {
      const res = await app.inject({
        method: target.method,
        url: target.url,
        headers: {
          cookie: cookiePart,
          "x-organizer-id": "acc_orga",
        },
      });
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain("Show Exclusivo Org A");
      expect(res.body).not.toContain("Porão Secreto A");
      expect(res.body).not.toContain(eventIdA);
    }

    // F2-CA05 (listagem): Organizador B vê apenas seus próprios eventos (ignora querystring)
    const orgBListHtml = await app.inject({
      method: "GET",
      url: "/organizer/events?organizerId=acc_orga",
      headers: { cookie: cookieOrgB },
    });
    expect(orgBListHtml.statusCode).toBe(200);
    expect(orgBListHtml.body).toContain("Meetup Exclusivo Org B");
    expect(orgBListHtml.body).not.toContain("Show Exclusivo Org A");
    expect(orgBListHtml.body).not.toContain(eventIdA);

    // F2-CA05 + CF-11 (URL direta e mutações): Organizador B recebe 403 sobre evento de A sem vazar dados
    const orgBAttacks: Array<{ method: "GET" | "POST" | "PATCH"; url: string }> = [
      { method: "GET", url: `/organizer/events/${eventIdA}` },
      { method: "POST", url: `/organizer/events/${eventIdA}/edit` },
      { method: "PATCH", url: `/organizer/events/${eventIdA}` },
      { method: "POST", url: `/organizer/events/${eventIdA}/publish` },
      { method: "POST", url: `/organizer/events/${eventIdA}/cancel` },
      { method: "POST", url: `/organizer/events/${eventIdA}/checkin` },
    ];

    for (const target of orgBAttacks) {
      const resHtml = await app.inject({
        method: target.method,
        url: target.url,
        headers: { cookie: cookieOrgB },
      });
      expect(resHtml.statusCode).toBe(403);
      expect(resHtml.body).not.toContain("Show Exclusivo Org A");
      expect(resHtml.body).not.toContain("Porão Secreto A");
      expect(resHtml.body).not.toContain("120,00");

      const resJson = await app.inject({
        method: target.method,
        url: target.url,
        headers: { cookie: cookieOrgB, accept: "application/json" },
      });
      expect(resJson.statusCode).toBe(403);
      expect(resJson.json()).toEqual({ error: "forbidden" });
    }

    // Organizador A continua acessando normalmente seu evento e estado permanece intacto (draft)
    const orgAGet = await app.inject({
      method: "GET",
      url: `/organizer/events/${eventIdA}`,
      headers: { cookie: cookieOrgA, accept: "application/json" },
    });
    expect(orgAGet.statusCode).toBe(200);
    expect(orgAGet.json().event.name).toBe("Show Exclusivo Org A");
    expect(orgAGet.json().event.status).toBe("draft");

    // Camada 2: middlewares explícitos requireParticipant, requireAuth e requireEventOwnership
    expect(
      (await app.inject({ method: "GET", url: "/test-only/participant-area" }))
        .statusCode
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/test-only/participant-area",
          headers: { cookie: cookieOrgA },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/test-only/participant-area",
          headers: { cookie: cookiePart },
        })
      ).statusCode
    ).toBe(200);

    expect(
      (await app.inject({ method: "GET", url: "/test-only/auth-area" })).statusCode
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/test-only/auth-area",
          headers: { cookie: cookiePart },
        })
      ).statusCode
    ).toBe(200);

    expect(
      (
        await app.inject({
          method: "GET",
          url: "/test-only/ownership/evt_sim_a",
          headers: { cookie: cookieOrgB, accept: "application/json" },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/test-only/ownership/evt_inexistente",
          headers: { cookie: cookieOrgA, accept: "application/json" },
        })
      ).statusCode
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/test-only/ownership/evt_sim_a",
          headers: { cookie: cookieOrgA, accept: "application/json" },
        })
      ).statusCode
    ).toBe(200);
  });

  it("não interfere em GET /health nem em rotas /api/partner/*", async () => {
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ ok: true });

    const partner = await app.inject({ method: "GET", url: "/api/partner/ping" });
    expect(partner.statusCode).toBe(200);
    expect(partner.json()).toEqual({ partnerBypass: true });
  });
});
