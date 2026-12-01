import assert from "node:assert/strict";
import test from "node:test";
import {
  getPublicRoom,
  isPublicRoomUnavailable,
} from "../src/services/room-rest.ts";

async function withMockedApiFetch(response, run) {
  const originalFetch = globalThis.fetch;
  const originalApiUrl = process.env.EXPO_PUBLIC_API_URL;
  process.env.EXPO_PUBLIC_API_URL = "http://localhost:3000";
  globalThis.fetch = async () => response;

  try {
    await run();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalApiUrl === undefined) {
      delete process.env.EXPO_PUBLIC_API_URL;
    } else {
      process.env.EXPO_PUBLIC_API_URL = originalApiUrl;
    }
  }
}

test("public room REST validation accepts an aborted room status", async () => {
  await withMockedApiFetch(
    {
      ok: true,
      json: async () => ({
        code: "ABCD",
        hostId: "host-player",
        players: [],
        settings: {
          gameMode: "impostor-classic",
          maxPlayers: 8,
          isPrivate: false,
        },
        gameStatus: "aborted",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    },
    async () => {
      const room = await getPublicRoom("ABCD");
      assert.equal(room.gameStatus, "aborted");
    },
  );
});

test("public room lookup identifies missing rooms as unavailable only on 404", async () => {
  await withMockedApiFetch(
    {
      ok: false,
      status: 404,
      json: async () => ({
        error: {
          code: "ROOM_NOT_FOUND",
          message: "Room does not exist.",
        },
      }),
    },
    async () => {
      assert.equal(await isPublicRoomUnavailable("ABCD"), true);
    },
  );

  await withMockedApiFetch(
    {
      ok: false,
      status: 503,
      json: async () => ({
        error: {
          code: "UNKNOWN",
          message: "Service unavailable.",
        },
      }),
    },
    async () => {
      assert.equal(await isPublicRoomUnavailable("ABCD"), false);
    },
  );

  await withMockedApiFetch(
    {
      ok: true,
      json: async () => ({
        code: "ABCD",
        hostId: "host-player",
        players: [],
        settings: {
          gameMode: "impostor-classic",
          maxPlayers: 8,
          isPrivate: false,
        },
        gameStatus: "in_progress",
        createdAt: "2026-01-01T00:00:00.000Z",
      }),
    },
    async () => {
      assert.equal(await isPublicRoomUnavailable("ABCD"), false);
    },
  );
});
