import type { Logger } from "./core/logger.js";
import { ServiceRegistry } from "./core/registry.js";
import type { GatewayConfig, ServiceAdapter } from "./core/types.js";
import { LogseqAdapter } from "./services/logseq/adapter.js";
import { NotesAdapter } from "./services/notes/adapter.js";

export type ServiceFactory = (config: GatewayConfig, logger: Logger) => ServiceAdapter;

/**
 * Central Service Registry Catalog.
 *
 * To add a new sync backend (e.g., "bookmarks", "json-state"):
 *   1. Implement ServiceAdapter in src/services/<name>/adapter.ts
 *   2. Register it below under SERVICE_FACTORIES
 *   3. Add "<name>" to ENABLED_SERVICES in .env
 */
export const SERVICE_FACTORIES: Record<string, ServiceFactory> = {
  logseq: (config, logger) => new LogseqAdapter(config, logger.child("logseq")),
  notes: (config, logger) => new NotesAdapter(config, logger.child("notes")),
};

export function createConfiguredRegistry(config: GatewayConfig, logger: Logger): ServiceRegistry {
  const registry = new ServiceRegistry(logger.child("registry"));

  for (const serviceName of config.enabledServices) {
    const factory = SERVICE_FACTORIES[serviceName];
    if (!factory) {
      logger.warn("Enabled service has no registered adapter factory; skipping", {
        service: serviceName,
        available: Object.keys(SERVICE_FACTORIES),
      });
      continue;
    }
    registry.register(factory(config, logger));
  }

  return registry;
}
