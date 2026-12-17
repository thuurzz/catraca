import "dotenv/config";

const dbHost = process.env.DB_HOST ?? "localhost";
const dbPort = process.env.DB_PORT ?? "5432";
const dbUser = process.env.DB_USER ?? "catraca";
const dbPassword = process.env.DB_PASSWORD ?? "catraca";
const dbName = process.env.DB_NAME ?? "catraca";

function parseNonNegativeIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(
      `Variável de ambiente inválida ${name}="${raw}": informe um inteiro não negativo.`
    );
  }
  return parsed;
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  host: process.env.HOST ?? "0.0.0.0",
  databaseUrl:
    process.env.DATABASE_URL ??
    `postgres://${dbUser}:${dbPassword}@${dbHost}:${dbPort}/${dbName}`,
  gatewayMode: process.env.GATEWAY_MODE ?? "simulated",
  gatewayFastMinMs: parseNonNegativeIntEnv("GATEWAY_FAST_MIN_MS", 2100),
  gatewayFastMaxMs: parseNonNegativeIntEnv("GATEWAY_FAST_MAX_MS", 4000),
  gatewaySlowMinMs: parseNonNegativeIntEnv("GATEWAY_SLOW_MIN_MS", 31000),
  gatewaySlowMaxMs: parseNonNegativeIntEnv("GATEWAY_SLOW_MAX_MS", 38000),
  gatewayPollIntervalMs: parseNonNegativeIntEnv("GATEWAY_POLL_INTERVAL_MS", 500),
  partnerApiKey: process.env.PARTNER_API_KEY ?? "partner-key-catraca-123",
} as const;
