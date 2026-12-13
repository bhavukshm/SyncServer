import type { LogLevel } from "./types.js";

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export class Logger {
  private readonly minPriority: number;

  constructor(
    private readonly scope: string,
    level: LogLevel = (process.env.LOG_LEVEL as LogLevel) || "info"
  ) {
    this.minPriority = LEVEL_PRIORITY[level] ?? LEVEL_PRIORITY.info;
  }

  child(subScope: string): Logger {
    const level = (process.env.LOG_LEVEL as LogLevel) || "info";
    return new Logger(`${this.scope}:${subScope}`, level);
  }

  debug(msg: string, meta?: Record<string, unknown>): void {
    this.write("debug", msg, meta);
  }

  info(msg: string, meta?: Record<string, unknown>): void {
    this.write("info", msg, meta);
  }

  warn(msg: string, meta?: Record<string, unknown>): void {
    this.write("warn", msg, meta);
  }

  error(msg: string, meta?: Record<string, unknown>): void {
    this.write("error", msg, meta);
  }

  private write(level: LogLevel, msg: string, meta?: Record<string, unknown>): void {
    if (LEVEL_PRIORITY[level] < this.minPriority) return;
    const entry = {
      ts: new Date().toISOString(),
      level,
      scope: this.scope,
      msg,
      ...(meta ? { meta } : {}),
    };
    const line = JSON.stringify(entry);
    if (level === "error" || level === "warn") {
      process.stderr.write(`${line}\n`);
    } else {
      process.stdout.write(`${line}\n`);
    }
  }
}
