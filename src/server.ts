import { buildApp } from "./app";
import { config } from "./config";
import { checkDbConnection, closePool } from "./db/pool";

async function start(): Promise<void> {
  const app = buildApp();

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "Encerrando aplicação...");
    try {
      await app.close();
      await closePool();
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  try {
    await checkDbConnection();
    app.log.info("Conexão com PostgreSQL verificada.");

    await app.listen({ port: config.port, host: config.host });
  } catch (err) {
    app.log.error(err, "Falha ao iniciar servidor");
    await closePool();
    process.exit(1);
  }
}

void start();
