import type { Logger } from "./logger.js";
import type { BackupResult, HealthStatus, ServiceAdapter } from "./types.js";

export class ServiceRegistry {
  private readonly adapters = new Map<string, ServiceAdapter>();

  constructor(private readonly logger: Logger) {}

  register(adapter: ServiceAdapter): void {
    const key = adapter.name.trim().toLowerCase();
    if (this.adapters.has(key)) {
      throw new Error(`Duplicate service adapter registered: ${key}`);
    }
    this.adapters.set(key, adapter);
  }

  get(name: string): ServiceAdapter | undefined {
    return this.adapters.get(name.trim().toLowerCase());
  }

  has(name: string): boolean {
    return this.adapters.has(name.trim().toLowerCase());
  }

  names(): Set<string> {
    return new Set(this.adapters.keys());
  }

  list(): ServiceAdapter[] {
    return Array.from(this.adapters.values());
  }

  async initAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      this.logger.info(`Initializing service adapter`, { service: adapter.name });
      await adapter.init();
    }
  }

  async healthCheckAll(): Promise<{
    status: "ok" | "degraded" | "error";
    services: Record<string, HealthStatus>;
  }> {
    const services: Record<string, HealthStatus> = {};
    let overall: "ok" | "degraded" | "error" = "ok";

    for (const [name, adapter] of this.adapters.entries()) {
      try {
        const result = await adapter.healthCheck();
        services[name] = result;
        if (result.status === "error") {
          overall = "error";
        } else if (result.status === "degraded" && overall === "ok") {
          overall = "degraded";
        }
      } catch (err) {
        overall = "error";
        services[name] = {
          service: name,
          status: "error",
          details: { error: err instanceof Error ? err.message : String(err) },
          timestamp: new Date().toISOString(),
        };
      }
    }

    return { status: overall, services };
  }

  async backupAll(targetDir?: string): Promise<BackupResult[]> {
    const results: BackupResult[] = [];
    for (const adapter of this.adapters.values()) {
      results.push(await adapter.backup(targetDir));
    }
    return results;
  }

  async shutdownAll(): Promise<void> {
    for (const adapter of this.adapters.values()) {
      if (adapter.shutdown) {
        try {
          await adapter.shutdown();
        } catch (err) {
          this.logger.error("Error shutting down adapter", {
            service: adapter.name,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }
  }
}
