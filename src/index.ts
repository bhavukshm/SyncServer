import { loadConfig } from "./core/config.js";
import { Logger } from "./core/logger.js";
import { createGatewayServer } from "./core/server.js";
import { createConfiguredRegistry } from "./services.config.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = new Logger("sync-gateway", config.logLevel);
  const registry = createConfiguredRegistry(config, logger);
  const gateway = createGatewayServer(config, registry, logger.child("http"));

  await gateway.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutdown signal received", { signal });
    try {
      await gateway.stop();
      logger.info("Sync Gateway stopped cleanly");
      process.exit(0);
    } catch (err) {
      logger.error("Error during shutdown", {
        error: err instanceof Error ? err.message : String(err),
      });
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  process.stderr.write(`Fatal startup error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
