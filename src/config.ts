import "dotenv/config";

const dbHost = process.env.DB_HOST ?? "localhost";
const dbPort = process.env.DB_PORT ?? "5432";
const dbUser = process.env.DB_USER ?? "catraca";
const dbPassword = process.env.DB_PASSWORD ?? "catraca";
const dbName = process.env.DB_NAME ?? "catraca";

export const config = {
  port: Number(process.env.PORT ?? 3000),
  host: process.env.HOST ?? "0.0.0.0",
  databaseUrl:
    process.env.DATABASE_URL ??
    `postgres://${dbUser}:${dbPassword}@${dbHost}:${dbPort}/${dbName}`,
  gatewayMode: process.env.GATEWAY_MODE ?? "simulated",
  partnerApiKey: process.env.PARTNER_API_KEY ?? "partner-key-catraca-123",
} as const;
