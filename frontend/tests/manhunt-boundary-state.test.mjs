import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearBoundaryAfterCountdownCancellation,
} from "../src/utils/manhunt-boundary-state.ts";

const cached = {
  roomCode: "TEST",
  boundary: {
    center: { latitude: 51.5074, longitude: -0.1278 },
    radiusMeters: 500,
  },
};

test("countdown cancellation clears only the matching room session boundary", () => {
  assert.deepEqual(
    clearBoundaryAfterCountdownCancellation(cached, "TEST", "session-1", {
      roomCode: "TEST",
      sessionId: "session-1",
      reason: "player_left",
    }),
    { roomCode: "TEST", boundary: null },
  );
  assert.equal(
    clearBoundaryAfterCountdownCancellation(cached, "TEST", "session-2", {
      roomCode: "TEST",
      sessionId: "session-1",
      reason: "player_left",
    }),
    cached,
  );
});
