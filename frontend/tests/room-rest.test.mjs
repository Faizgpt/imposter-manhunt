import assert from "node:assert/strict";
import test from "node:test";
import { getPublicRoom } from "../src/services/room-rest.ts";

test("public room REST validation accepts an aborted room status", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiUrl = process.env.EXPO_PUBLIC_API_URL;
  process.env.EXPO_PUBLIC_API_URL = "http://localhost:3000";
  globalThis.fetch = async () => ({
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
  });

  try {
    const room = await getPublicRoom("ABCD");
    assert.equal(room.gameStatus, "aborted");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalApiUrl === undefined) {
      delete process.env.EXPO_PUBLIC_API_URL;
    } else {
      process.env.EXPO_PUBLIC_API_URL = originalApiUrl;
    }
  }
});
