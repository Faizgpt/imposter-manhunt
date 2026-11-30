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
const RECOVERY_FIXTURE_ROOM_ID = "a8300000-0000-4000-8000-000000000001";
const RECOVERY_FIXTURE_PLAYER_ID = "a8400000-0000-4000-8000-000000000001";
const RECOVERY_FIXTURE_ROOM_CODE = "ZQVR";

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
    let recoveryFixtureCleanupNeeded = false;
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
    const deleteRecoveryFixture = async (): Promise<void> => {
      if (!recoveryFixtureCleanupNeeded || !leaseProbePool) {
        return;
      }
      await leaseProbePool.query(
        "DELETE FROM public.rooms WHERE id = $1",
        [RECOVERY_FIXTURE_ROOM_ID],
      );
      recoveryFixtureCleanupNeeded = false;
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

      recoveryFixtureCleanupNeeded = true;
      const fixtureClient = await probePool.connect();
      try {
        await fixtureClient.query("BEGIN");
        try {
          await fixtureClient.query(
            `INSERT INTO public.rooms (
               id, room_code, game_mode, settings, max_players,
               host_player_id, expires_at
             )
             VALUES (
               $1, $2, 'impostor-classic', $3::jsonb, 4, $4,
               clock_timestamp() + interval '1 day'
             )`,
            [
              RECOVERY_FIXTURE_ROOM_ID,
              RECOVERY_FIXTURE_ROOM_CODE,
              JSON.stringify({
                gameMode: "impostor-classic",
                maxPlayers: 4,
                isPrivate: false,
                classicImpostor: {
                  impostorCount: 1,
                  discussionDurationSeconds: 60,
                  votingDurationSeconds: 30,
                },
              }),
              RECOVERY_FIXTURE_PLAYER_ID,
            ],
          );
          await fixtureClient.query(
            `INSERT INTO public.room_players (
               player_id, room_id, nickname, membership_status,
               connection_status, reconnect_token_hash
             )
             VALUES ($1, $2, 'Recovery Host', 'active', 'connected', $3)`,
            [
              RECOVERY_FIXTURE_PLAYER_ID,
              RECOVERY_FIXTURE_ROOM_ID,
              Buffer.alloc(32, 0x5a),
            ],
          );
          await fixtureClient.query("COMMIT");
        } catch (error) {
          try {
            await fixtureClient.query("ROLLBACK");
          } catch (rollbackError) {
            throw new AggregateError(
              [error, rollbackError],
              "Recovery fixture insert failed and rollback also failed.",
              { cause: error },
            );
          }
          throw error;
        }
      } finally {
        fixtureClient.release();
      }

      const fixtureStateQuery = `
        SELECT r.lifecycle_status, r.game_status,
               r.version::text AS room_version,
               rp.membership_status, rp.connection_status,
               rp.reconnect_deadline_at,
               rp.disconnect_generation::text AS disconnect_generation
        FROM public.rooms AS r
        JOIN public.room_players AS rp ON rp.room_id = r.id
        WHERE r.id = $1 AND rp.player_id = $2
      `;
      const initialFixtureState = await probePool.query<{
        lifecycle_status: string;
        game_status: string;
        room_version: string;
        membership_status: string;
        connection_status: string;
        reconnect_deadline_at: Date | null;
        disconnect_generation: string;
      }>(fixtureStateQuery, [
        RECOVERY_FIXTURE_ROOM_ID,
        RECOVERY_FIXTURE_PLAYER_ID,
      ]);
      assert.deepEqual(initialFixtureState.rows[0], {
        lifecycle_status: "active",
        game_status: "waiting",
        room_version: "1",
        membership_status: "active",
        connection_status: "connected",
        reconnect_deadline_at: null,
        disconnect_generation: "0",
      });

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

      const recoveredFixtureState = await probePool.query<{
        lifecycle_status: string;
        game_status: string;
        room_version: string;
        membership_status: string;
        connection_status: string;
        reconnect_deadline_at: Date | null;
        disconnect_generation: string;
      }>(fixtureStateQuery, [
        RECOVERY_FIXTURE_ROOM_ID,
        RECOVERY_FIXTURE_PLAYER_ID,
      ]);
      const recoveredState = recoveredFixtureState.rows[0];
      assert.ok(recoveredState);
      assert.equal(recoveredState.lifecycle_status, "active");
      assert.equal(recoveredState.game_status, "waiting");
      assert.equal(recoveredState.room_version, "2");
      assert.equal(recoveredState.membership_status, "active");
      assert.equal(recoveredState.connection_status, "disconnected");
      assert.equal(recoveredState.disconnect_generation, "1");
      assert.ok(recoveredState.reconnect_deadline_at instanceof Date);
      assert.ok(
        Number.isFinite(recoveredState.reconnect_deadline_at.getTime())
          && recoveredState.reconnect_deadline_at.getTime() > Date.now(),
        "Recovery must persist a valid future reconnect deadline.",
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
        deleteRecoveryFixture,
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
