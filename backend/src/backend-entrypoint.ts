import type { AddressInfo } from "node:net";
import {
  createBackendServer,
  createDurableBackendServer,
} from "./server.js";
import type {
  BackendServer,
  DurableBackendServerOptions,
} from "./server.js";
import type { BackendConfig } from "./config/env.js";

const DURABLE_POSTGRES_CONNECTION_TIMEOUT_MS = 10_000;
const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM"] as const;

type EntrypointServer = Pick<BackendServer, "listen" | "close">;
type ListenState = "not_started" | "pending" | "listening" | "failed" | "closed";

type EntrypointLog = {
  level: "info" | "error";
  message: string;
  port?: number;
  signal?: NodeJS.Signals;
  error?: string;
  failurePhase?: "startup_cleanup";
};

export interface BackendEntrypointDependencies {
  createMemoryServer(config: BackendConfig): EntrypointServer;
  createDurableServer(
    config: BackendConfig,
    options: DurableBackendServerOptions,
  ): Promise<EntrypointServer>;
  registerSignalHandler(
    signal: NodeJS.Signals,
    handler: () => void,
  ): void;
  log(entry: EntrypointLog): void;
  setExitCode(code: number): void;
}

export interface BackendEntrypointLifecycle {
  readonly startup: Promise<void>;
  shutdown(signal: NodeJS.Signals): Promise<void>;
}

const DEFAULT_DEPENDENCIES: BackendEntrypointDependencies = {
  createMemoryServer: createBackendServer,
  createDurableServer: createDurableBackendServer,
  registerSignalHandler: (signal, handler) => {
    process.once(signal, handler);
  },
  log: (entry) => {
    const write = entry.level === "error" ? console.error : console.info;
    write(JSON.stringify(entry));
  },
  setExitCode: (code) => {
    process.exitCode = code;
  },
};

function getErrorDetail(
  error: unknown,
  roomRuntimeMode: BackendConfig["roomRuntimeMode"],
): string {
  if (roomRuntimeMode === "durable") {
    return "Durable backend operation failed.";
  }
  return error instanceof Error ? error.message : String(error);
}

function getDurableStartupCleanupFailurePhase(
  error: unknown,
): "startup_cleanup" | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }
  const phase = Object.getOwnPropertyDescriptor(error, "phase")?.value;
  return phase === "startup_cleanup" ? phase : undefined;
}

export function startBackendEntrypoint(
  config: BackendConfig,
  overrides: Partial<BackendEntrypointDependencies> = {},
): BackendEntrypointLifecycle {
  const dependencies = { ...DEFAULT_DEPENDENCIES, ...overrides };
  let server: EntrypointServer | undefined;
  let closePromise: Promise<void> | undefined;
  let listenPromise: Promise<AddressInfo | undefined> | undefined;
  let listenState: ListenState = "not_started";
  let shutdownRequested = false;
  let shutdownPromise: Promise<void> | undefined;
  let startupFailed = false;

  const closeServer = (): Promise<void> => {
    if (!server) {
      return Promise.resolve();
    }
    if (!closePromise) {
      const activeServer = server;
      try {
        closePromise = activeServer.close().then(() => {
          listenState = "closed";
        });
      } catch (error) {
        closePromise = Promise.reject(error);
      }
    }
    return closePromise;
  };

  const startup = Promise.resolve().then(async () => {
    if (shutdownRequested) {
      return;
    }
    try {
      if (config.roomRuntimeMode === "memory") {
        server = dependencies.createMemoryServer(config);
      } else {
        if (!config.databaseUrl) {
          throw new Error(
            "DATABASE_URL must be configured when ROOM_RUNTIME_MODE=durable.",
          );
        }
        server = await dependencies.createDurableServer(config, {
          poolConfig: {
            connectionString: config.databaseUrl,
            connectionTimeoutMillis: DURABLE_POSTGRES_CONNECTION_TIMEOUT_MS,
          },
        });
      }

      if (shutdownRequested) {
        await closeServer();
        return;
      }
      listenState = "pending";
      listenPromise = server.listen().then(
        async (address) => {
          listenState = "listening";
          if (shutdownRequested) {
            await closeServer();
            return undefined;
          }
          return address;
        },
        (error: unknown) => {
          listenState = "failed";
          throw error;
        },
      );
      const address = await listenPromise;
      if (!address || shutdownRequested) {
        await closeServer();
        return;
      }
      dependencies.log({
        level: "info",
        message: "Backend server listening.",
        port: address.port,
      });
    } catch (error) {
      startupFailed = true;
      dependencies.setExitCode(1);
      const failurePhase = config.roomRuntimeMode === "durable"
        ? getDurableStartupCleanupFailurePhase(error)
        : undefined;
      dependencies.log({
        level: "error",
        message: "Backend server failed to start.",
        error: getErrorDetail(error, config.roomRuntimeMode),
        ...(failurePhase ? { failurePhase } : {}),
      });
      if (server) {
        try {
          await closeServer();
        } catch (cleanupError) {
          dependencies.log({
            level: "error",
            message: "Backend server startup cleanup failed.",
            error: getErrorDetail(cleanupError, config.roomRuntimeMode),
          });
        }
      }
    }
  });

  const shutdown = (signal: NodeJS.Signals): Promise<void> => {
    if (shutdownPromise) {
      return shutdownPromise;
    }
    shutdownRequested = true;
    dependencies.log({
      level: "info",
      message: "Backend server shutting down.",
      signal,
    });
    shutdownPromise = (async () => {
      if (listenState === "pending" && listenPromise) {
        await listenPromise.catch(() => undefined);
      }
      await startup;
      if (listenState !== "closed") {
        await closeServer();
      }
      if (!startupFailed) {
        dependencies.setExitCode(0);
      }
    })().catch((error: unknown) => {
      dependencies.setExitCode(1);
      dependencies.log({
        level: "error",
        message: "Backend server shutdown failed.",
        error: getErrorDetail(error, config.roomRuntimeMode),
      });
    });
    return shutdownPromise;
  };

  for (const signal of SHUTDOWN_SIGNALS) {
    dependencies.registerSignalHandler(signal, () => {
      void shutdown(signal);
    });
  }

  return { startup, shutdown };
}
