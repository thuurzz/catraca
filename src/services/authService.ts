import crypto from "node:crypto";
import * as db from "../db/pool";
import { AuthenticatedAccount } from "../types/fastify";
import { SESSION_MAX_AGE_SECONDS } from "../utils/cookies";

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 4;

export type AuthErrorCode =
  | "validation_error"
  | "email_already_exists"
  | "invalid_credentials"
  | "unauthorized"
  | "forbidden";

export class AuthServiceError extends Error {
  public readonly code: AuthErrorCode;
  public readonly statusCode: number;

  constructor(code: AuthErrorCode, statusCode: number, message: string) {
    super(message);
    this.name = "AuthServiceError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

interface AccountRow {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  role: "participant" | "organizer";
}

interface AccountPublicRow {
  id: string;
  name: string;
  email: string;
  role: "participant" | "organizer";
}

export interface RegisterParticipantInput {
  name: unknown;
  email: unknown;
  password: unknown;
}

export interface AuthenticateInput {
  email: unknown;
  password: unknown;
}

export interface AuthSessionResult {
  account: AuthenticatedAccount;
  sessionToken: string;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function validateEmail(email: string): boolean {
  return EMAIL_REGEX.test(normalizeEmail(email));
}

/**
 * Decisão 2.2 (spec F2): neste MVP de estudo, accounts.password_hash armazena a senha
 * em texto claro para manter compatibilidade direta com a seed SQL determinística.
 * Encapsulado para futura substituição por scrypt/argon2 em produção.
 */
export function encodePassword(plain: string): string {
  return plain;
}

export function verifyPassword(plain: string, stored: string): boolean {
  const plainBuf = Buffer.from(plain, "utf8");
  const storedBuf = Buffer.from(stored, "utf8");
  if (plainBuf.length !== storedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(plainBuf, storedBuf);
}

function generateAccountId(): string {
  return `acc_${crypto.randomBytes(6).toString("hex")}`;
}

function generateSessionToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

function toAuthenticatedAccount(row: AccountPublicRow): AuthenticatedAccount {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
  };
}

function getPgErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

async function createSessionForAccount(accountId: string): Promise<string> {
  const token = generateSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1000);

  await db.query(
    `INSERT INTO sessions (token, account_id, expires_at)
     VALUES ($1, $2, $3)`,
    [token, accountId, expiresAt.toISOString()]
  );

  return token;
}

export async function registerParticipant(
  input: RegisterParticipantInput
): Promise<AuthSessionResult> {
  const rawName = typeof input.name === "string" ? input.name.trim() : "";
  const rawEmail = typeof input.email === "string" ? normalizeEmail(input.email) : "";
  const rawPassword = typeof input.password === "string" ? input.password : "";

  if (!rawName) {
    throw new AuthServiceError(
      "validation_error",
      422,
      "Informe seu nome completo."
    );
  }

  if (!rawEmail || !validateEmail(rawEmail)) {
    throw new AuthServiceError(
      "validation_error",
      422,
      "Informe um e-mail válido."
    );
  }

  if (rawPassword.length < MIN_PASSWORD_LENGTH) {
    throw new AuthServiceError(
      "validation_error",
      422,
      `A senha deve ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`
    );
  }

  const existing = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE LOWER(email) = $1 LIMIT 1`,
    [rawEmail]
  );

  if (existing.rows.length > 0) {
    throw new AuthServiceError(
      "email_already_exists",
      409,
      "Já existe uma conta cadastrada com este e-mail."
    );
  }

  const id = generateAccountId();
  const storedPassword = encodePassword(rawPassword);

  try {
    const inserted = await db.query<AccountPublicRow>(
      `INSERT INTO accounts (id, name, email, password_hash, role)
       VALUES ($1, $2, $3, $4, 'participant')
       RETURNING id, name, email, role`,
      [id, rawName, rawEmail, storedPassword]
    );

    const account = toAuthenticatedAccount(inserted.rows[0]);
    const sessionToken = await createSessionForAccount(account.id);

    return { account, sessionToken };
  } catch (err) {
    if (getPgErrorCode(err) === "23505") {
      throw new AuthServiceError(
        "email_already_exists",
        409,
        "Já existe uma conta cadastrada com este e-mail."
      );
    }
    throw err;
  }
}

export async function authenticate(
  input: AuthenticateInput
): Promise<AuthSessionResult> {
  const email = typeof input.email === "string" ? normalizeEmail(input.email) : "";
  const password = typeof input.password === "string" ? input.password : "";

  if (!email || !password) {
    throw new AuthServiceError(
      "invalid_credentials",
      401,
      "E-mail ou senha inválidos"
    );
  }

  const result = await db.query<AccountRow>(
    `SELECT id, name, email, password_hash, role
     FROM accounts
     WHERE LOWER(email) = $1
     LIMIT 1`,
    [email]
  );

  if (result.rows.length === 0) {
    throw new AuthServiceError(
      "invalid_credentials",
      401,
      "E-mail ou senha inválidos"
    );
  }

  const row = result.rows[0];
  if (!verifyPassword(password, row.password_hash)) {
    throw new AuthServiceError(
      "invalid_credentials",
      401,
      "E-mail ou senha inválidos"
    );
  }

  const account = toAuthenticatedAccount(row);
  const sessionToken = await createSessionForAccount(account.id);

  return { account, sessionToken };
}

export const login = authenticate;

export async function getAccountBySessionToken(
  token: string
): Promise<AuthenticatedAccount | null> {
  if (!token) {
    return null;
  }

  const result = await db.query<AccountPublicRow>(
    `SELECT a.id, a.name, a.email, a.role
     FROM sessions s
     JOIN accounts a ON a.id = s.account_id
     WHERE s.token = $1 AND s.expires_at > NOW()
     LIMIT 1`,
    [token]
  );

  if (result.rows.length === 0) {
    return null;
  }

  return toAuthenticatedAccount(result.rows[0]);
}

export const getSessionAccount = getAccountBySessionToken;

export async function revokeSession(token: string): Promise<void> {
  if (!token) {
    return;
  }

  await db.query(`DELETE FROM sessions WHERE token = $1`, [token]);
}

export const logout = revokeSession;

export function assertEventOwnership(
  account: AuthenticatedAccount | null | undefined,
  eventOrganizerId: string
): void {
  if (!account) {
    throw new AuthServiceError("unauthorized", 401, "Acesso não autorizado");
  }

  if (account.role !== "organizer" || account.id !== eventOrganizerId) {
    throw new AuthServiceError("forbidden", 403, "Acesso negado");
  }
}
