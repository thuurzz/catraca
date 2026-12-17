import { FastifyReply, FastifyRequest } from "fastify";
import {
  PartnerKeyVerifier,
  verifyPartnerApiKey,
} from "../services/partnerKeys";

export function createRequirePartnerApiKey(
  verifier: PartnerKeyVerifier = verifyPartnerApiKey
) {
  return async function requirePartnerApiKeyHook(
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<FastifyReply | void> {
    const rawHeader = request.headers["x-api-key"];
    if (typeof rawHeader !== "string" || rawHeader.trim().length === 0) {
      return reply.code(401).send({ error: "unauthorized" });
    }

    const isValid = await verifier(rawHeader);
    if (!isValid) {
      return reply.code(401).send({ error: "unauthorized" });
    }
  };
}

export const requirePartnerApiKey = createRequirePartnerApiKey();
