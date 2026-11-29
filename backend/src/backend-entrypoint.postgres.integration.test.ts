import assert from "node:assert/strict";
import { get } from "node:http";
import { test } from "node:test";
import type { Pool } from "pg";
import { loadConfig } from "./config/env.js";
import {
  acquireRoomRuntimeLease,
  createPostgresPool,
  RoomRuntimeLeaseUnavailableError,
} from "./db/postgres.js";
import type { RoomRuntimeLease } from "./db/postgres.js";
import { startBackendEntrypoint } from "./backend-entrypoint.js";
import type {
  BackendEntrypointDependencies,
  BackendEntrypointLifecycle,
} from "./backend-entrypoint.js";
import type { BackendReadinessResponse } from "./app.js";

const TEST_DATABASE_URL =
  "postgresql://postgres:ci-trust-auth-only@127.0.0.1:55432/durable_room_test";

const EXPECTED_CI_DATABASE_ENVIRONMENT = {
  ROOM_REPOSITORY_TEST_DATABASE: "durable_room_test",
  ROOM_REPOSITORY_TEST_USER: "postgres",
  ROOM_RUNTIME_FENCING_TEST_DATABASE: "durable_room_test",
  ROOM_RUNTIME_FENCING_TEST_USER: "postgres",
  ROOM_RUNTIME_LEASE_TEST_DATABASE: "durable_room_test",
  ROOM_RUNTIME_LEASE_TEST_USER: "postgres",
} as const;

test(
  "durable backend entrypoint starts, serves readiness, and releases its PostgreSQL lease",
  { skip: process.env.DURABLE_ROOM_CI_DATABASE === undefined },
  async () => {
    assert.equal(process.env.DURABLE_ROOM_CI_DATABASE, "1");
    for (const [name, expected] of Object.entries(
      EXPECTED_CI_DATABASE_ENVIRONMENT,
    )) {
      assert.equal(
        process.env[name],
        expected,
        `${name} must target the disposable durable-room CI database.`,
      );
    }

    const databaseUrl = new URL(TEST_DATABASE_URL);
    assert.equal(databaseUrl.protocol, "postgresql:");
    assert.equal(databaseUrl.hostname, "127.0.0.1");
    assert.equal(databaseUrl.port, "55432");
    assert.equal(databaseUrl.username, "postgres");
    assert.equal(databaseUrl.pathname, "/durable_room_test");

    const config = {
      ...loadConfig({
        ROOM_RUNTIME_MODE: "durable",
        DATABASE_URL: TEST_DATABASE_URL,
        NODE_ENV: "test",
        PORT: "3000",
      }),
      port: 0,
    };
    const logs: Parameters<BackendEntrypointDependencies["log"]>[0][] = [];
    const exitCodes: number[] = [];
    let lifecycle: BackendEntrypointLifecycle | undefined;
    let leaseProbePool: Pool | undefined;
    let unexpectedRunningLease: RoomRuntimeLease | undefined;
    let verificationLease: RoomRuntimeLease | undefined;
    let shutdownPromise: Promise<void> | undefined;
    const shutdownBackend = (): Promise<void> => {
      if (!lifecycle) {
        return Promise.resolve();
      }
      if (!shutdownPromise) {
        const activeLifecycle = lifecycle;
        shutdownPromise = Promise.resolve().then(() =>
          activeLifecycle.shutdown("SIGTERM"),
        );
      }
      return shutdownPromise;
    };
    const releaseUnexpectedRunningLease = async (): Promise<void> => {
      const lease = unexpectedRunningLease;
      unexpectedRunningLease = undefined;
      await lease?.release();
    };
    const releaseVerificationLease = async (): Promise<void> => {
      const lease = verificationLease;
      verificationLease = undefined;
      await lease?.release();
    };
    const closeLeaseProbePool = async (): Promise<void> => {
      const pool = leaseProbePool;
      leaseProbePool = undefined;
      await pool?.end();
    };

    let testFailed = false;
    let testFailure: unknown;
    const cleanupErrors: unknown[] = [];
    try {
      const probePool = createPostgresPool({
        connectionString: TEST_DATABASE_URL,
        connectionTimeoutMillis: 5_000,
        max: 1,
      });
      leaseProbePool = probePool;
      lifecycle = startBackendEntrypoint(config, {
        registerSignalHandler() {},
        log: (entry) => logs.push(entry),
        setExitCode: (code) => exitCodes.push(code),
      });

      await lifecycle.startup;

      const listeningLog = logs.find(
        (entry) => entry.message === "Backend server listening.",
      );
      assert.ok(listeningLog);
      assert.ok(
        typeof listeningLog.port === "number" && listeningLog.port > 0,
        "The entrypoint must report the actual ephemeral HTTP port.",
      );

      const { statusCode, body } = await new Promise<{
        statusCode: number | undefined;
        body: string;
      }>((resolve, reject) => {
        const request = get(
          {
            hostname: "127.0.0.1",
            port: listeningLog.port,
            path: "/ready",
            agent: false,
          },
          (response) => {
            let responseBody = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              responseBody += chunk;
            });
            response.on("end", () => {
              resolve({ statusCode: response.statusCode, body: responseBody });
            });
            response.on("error", reject);
          },
        );
        request.setTimeout(5_000, () => {
          request.destroy(new Error("HTTP readiness request timed out."));
        });
        request.once("close", () => request.setTimeout(0));
        request.on("error", reject);
      });
      assert.equal(statusCode, 200);
      const readiness = JSON.parse(body) as BackendReadinessResponse;
      assert.equal(readiness.acceptingTraffic, true);
      assert.equal(readiness.databaseLeaseOwned, true);
      assert.equal(readiness.waitingRoomRecoveryCompleted, true);
      assert.equal(readiness.durableRuntimeReadiness, "serving_ready");
      assert.equal(readiness.durableRuntimeInitialized, true);

      await assert.rejects(
        async () => {
          unexpectedRunningLease = await acquireRoomRuntimeLease(probePool);
        },
        RoomRuntimeLeaseUnavailableError,
      );
      assert.equal(unexpectedRunningLease, undefined);

      await shutdownBackend();
      assert.deepEqual(exitCodes, [0]);

      verificationLease = await acquireRoomRuntimeLease(probePool);
      await verificationLease.checkOwnership();
      await releaseVerificationLease();
    } catch (error) {
      testFailed = true;
      testFailure = error;
    } finally {
      for (const cleanup of [
        shutdownBackend,
        releaseUnexpectedRunningLease,
        releaseVerificationLease,
        closeLeaseProbePool,
      ]) {
        try {
          await cleanup();
        } catch (error) {
          cleanupErrors.push(error);
        }
      }

      for (const entry of logs) {
        if (
          entry.message === "Backend server failed to start."
          && entry.failurePhase === "startup_cleanup"
        ) {
          cleanupErrors.push(
            new Error("Durable backend startup cleanup failed."),
          );
        }
        if (
          entry.message === "Backend server startup cleanup failed."
          || entry.message === "Backend server shutdown failed."
        ) {
          cleanupErrors.push(
            new Error(
              entry.error
                ? `${entry.message}: ${entry.error}`
                : entry.message,
            ),
          );
        }
      }
    }

    if (testFailed) {
      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          cleanupErrors,
          "The PostgreSQL integration test and its cleanup both failed.",
          { cause: testFailure },
        );
      }
      throw testFailure;
    }
    if (cleanupErrors.length === 1) {
      throw cleanupErrors[0];
    }
    if (cleanupErrors.length > 1) {
      throw new AggregateError(
        cleanupErrors,
        "PostgreSQL integration test cleanup failed.",
      );
    }
  },
);
