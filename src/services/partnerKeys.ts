import crypto from "node:crypto";
import { config } from "../config";
import * as db from "../db/pool";

export type PartnerKeyVerifier = (apiKey: string) => Promise<boolean>;

interface PartnerKeyRow {
  id: string;
  name: string;
  active: boolean;
}

function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function verifyPartnerApiKey(apiKey: string): Promise<boolean> {
  if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
    return false;
  }

  const result = await db.query<PartnerKeyRow>(
    `SELECT id, name, active
       FROM partner_keys
      WHERE api_key = $1`,
    [apiKey]
  );

  if (result.rows.length > 0) {
    return Boolean(result.rows[0].active);
  }

  const envOverride = process.env.PARTNER_API_KEY;
  if (typeof envOverride === "string" && envOverride.trim().length > 0) {
    const expected =
      envOverride === config.partnerApiKey ? config.partnerApiKey : envOverride;
    return timingSafeEqualStrings(apiKey, expected);
  }

  return false;
}
