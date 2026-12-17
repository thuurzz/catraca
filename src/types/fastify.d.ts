export type AuthRole = "visitor" | "participant" | "organizer";

export interface AuthenticatedAccount {
  id: string;
  name: string;
  email: string;
  role: "participant" | "organizer";
}

export interface AuthContext {
  role: AuthRole;
  user: AuthenticatedAccount | null;
  sessionToken: string | null;
}

declare module "fastify" {
  interface FastifyRequest {
    auth: AuthContext;
    account?: AuthenticatedAccount | null;
    organizer?: AuthenticatedAccount;
  }
}
