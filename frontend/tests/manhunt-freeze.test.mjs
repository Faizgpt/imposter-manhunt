import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { MANHUNT_EVENTS } from "@impostor/api";
import { localizeManhuntError } from "../src/i18n/manhunt-errors.ts";
import {
  activateManhuntFreeze,
  canActivateManhuntFreeze,
  shouldPauseManhuntLocationSubmissions,
} from "../src/utils/manhunt-freeze.ts";

const requestId = "00000000-0000-4000-8000-000000000001";

const validHunterContext = {
  gamePhase: "active",
  ownTeam: "hunter",
  freezeAvailable: true,
  sessionId: "session",
  sessionRoomCode: "ROOM",
  roomCode: "ROOM",
  assignedPlayerId: "hunter",
  currentPlayerId: "hunter",
  isCaught: false,
};

function createActivation(context = validHunterContext, overrides = {}) {
  const state = {
    pendingChanges: [],
    requests: [],
    errors: [],
    successes: 0,
  };
  const options = {
    pendingRef: { current: false },
    getContext: () => context,
    onPendingChange: (pending) => state.pendingChanges.push(pending),
    createRequestId: () => requestId,
    send: async (request) => {
      state.requests.push(request);
      return { ok: true, data: undefined };
    },
    onError: (message) => state.errors.push(message),
    onSuccess: () => {
      state.successes += 1;
    },
    ...overrides,
  };
  return { options, state };
}

test("only an active configured Hunter with current room and player state can activate Freeze", () => {
  assert.equal(canActivateManhuntFreeze(validHunterContext), true);

  for (const context of [
    { ...validHunterContext, ownTeam: "runner" },
    { ...validHunterContext, freezeAvailable: false },
    { ...validHunterContext, gamePhase: "countdown" },
    { ...validHunterContext, sessionId: null },
    { ...validHunterContext, sessionRoomCode: "OTHER" },
    { ...validHunterContext, currentPlayerId: "another-player" },
    { ...validHunterContext, isCaught: true },
  ]) {
    assert.equal(canActivateManhuntFreeze(context), false);
  }
});

test("Freeze request sends only room code, session ID, and a UUID request ID", async () => {
  const { options, state } = createActivation();

  assert.equal(await activateManhuntFreeze(options), true);
  assert.deepEqual(state.requests, [
    {
      event: MANHUNT_EVENTS.FREEZE,
      payload: {
        roomCode: "ROOM",
        sessionId: "session",
        requestId,
      },
    },
  ]);
  assert.deepEqual(
    Object.keys(state.requests[0].payload).sort(),
    ["requestId", "roomCode", "sessionId"],
  );
  assert.match(state.requests[0].payload.requestId, /^[0-9a-f-]{36}$/i);
  assert.equal(state.successes, 1);
  assert.equal(options.pendingRef.current, false);
});

test("ineligible roles and unavailable or stale sessions do not submit Freeze", async () => {
  const invalidContexts = [
    { ...validHunterContext, ownTeam: "runner" },
    { ...validHunterContext, freezeAvailable: false },
    { ...validHunterContext, sessionId: null },
    { ...validHunterContext, sessionRoomCode: "OTHER" },
    { ...validHunterContext, currentPlayerId: "another-player" },
  ];

  for (const context of invalidContexts) {
    const { options, state } = createActivation(context);
    assert.equal(await activateManhuntFreeze(options), false);
    assert.equal(state.requests.length, 0);
    assert.equal(options.pendingRef.current, false);
  }
});

test("repeated activation while an acknowledgement is pending submits once", async () => {
  let resolveResponse;
  const { options, state } = createActivation(validHunterContext, {
    send: (request) => {
      state.requests.push(request);
      return new Promise((resolve) => {
        resolveResponse = resolve;
      });
    },
  });

  const first = activateManhuntFreeze(options);
  assert.equal(options.pendingRef.current, true);
  assert.equal(await activateManhuntFreeze(options), false);
  assert.equal(state.requests.length, 1);

  resolveResponse({ ok: true, data: undefined });
  assert.equal(await first, true);
  assert.deepEqual(state.pendingChanges, [true, false]);
  assert.equal(options.pendingRef.current, false);
});

test("pending state clears after an error acknowledgement and a rejected request", async () => {
  const errorMessage = "A Freeze activation is already in progress.";
  const rejectedAck = createActivation(validHunterContext, {
    send: async () => ({
      ok: false,
      error: { code: "GAME_NOT_READY", message: errorMessage },
    }),
  });

  assert.equal(await activateManhuntFreeze(rejectedAck.options), false);
  assert.deepEqual(rejectedAck.state.errors, [errorMessage]);
  assert.deepEqual(rejectedAck.state.pendingChanges, [true, false]);
  assert.equal(rejectedAck.options.pendingRef.current, false);

  const rejectedRequest = createActivation(validHunterContext, {
    send: async () => {
      throw new Error("request failed");
    },
  });
  assert.equal(await activateManhuntFreeze(rejectedRequest.options), false);
  assert.deepEqual(rejectedRequest.state.errors, ["request failed"]);
  assert.deepEqual(rejectedRequest.state.pendingChanges, [true, false]);
  assert.equal(rejectedRequest.options.pendingRef.current, false);
});

test("Freeze server errors use localized configuration, game, authorization, location, and overlap feedback", () => {
  const localized = (message) => localizeManhuntError(message, (key) => key);
  const errorKeys = [
    [
      "Freeze is disabled until an approved range is configured.",
      "manhunt.error.freezeUnavailable",
    ],
    ["Manhunt is not active.", "manhunt.error.gameNotActive"],
    [
      "This player is not active in Manhunt.",
      "manhunt.error.playerNotActive",
    ],
    [
      "Only hunters can use Freeze.",
      "manhunt.error.freezeAuthorization",
    ],
    [
      "Player is not participating in this Manhunt.",
      "manhunt.error.notParticipating",
    ],
    [
      "A recent, accurate Hunter location is required to use Freeze.",
      "manhunt.error.freezeLocation",
    ],
    [
      "A Freeze activation is already in progress.",
      "manhunt.error.freezeOverlap",
    ],
    [
      "This Freeze activation request has already been used.",
      "manhunt.error.freezeRequestUsed",
    ],
    ["Could not activate Freeze.", "manhunt.error.activateFreeze"],
  ];

  for (const [message, key] of errorKeys) {
    assert.equal(localized(message), key);
  }
});

test("only a Hider with an unexpired authoritative frozen deadline pauses location submissions", () => {
  const deadline = Date.parse("2026-01-01T00:00:07.000Z");
  assert.equal(
    shouldPauseManhuntLocationSubmissions(
      "runner",
      "frozen",
      new Date(deadline).toISOString(),
      deadline - 1,
    ),
    true,
  );
  assert.equal(
    shouldPauseManhuntLocationSubmissions(
      "runner",
      "frozen",
      new Date(deadline).toISOString(),
      deadline,
    ),
    false,
  );
  assert.equal(
    shouldPauseManhuntLocationSubmissions(
      "runner",
      "frozen",
      new Date(deadline).toISOString(),
      deadline + 1,
    ),
    false,
  );
  assert.equal(
    shouldPauseManhuntLocationSubmissions(
      "runner",
      "warning",
      new Date(deadline).toISOString(),
      deadline - 1,
    ),
    false,
  );
  assert.equal(
    shouldPauseManhuntLocationSubmissions(
      "hunter",
      "frozen",
      new Date(deadline).toISOString(),
      deadline - 1,
    ),
    false,
  );
});

test("map wires the Hunter control and synchronized Freeze deadline into location and panel visibility", async () => {
  const source = await readFile(
    new URL("../app/manhunt/map.tsx", import.meta.url),
    "utf8",
  );
  const normalizedSource = source.replace(/\r\n/g, "\n");
  const locationEffectStart = normalizedSource.indexOf(
    "  useEffect(() => {\n    if (!canSubmitLocation",
  );
  const locationEffectEnd = normalizedSource.indexOf(
    "\n  useEffect(",
    locationEffectStart + 1,
  );
  assert.ok(locationEffectStart >= 0 && locationEffectEnd > locationEffectStart);
  const locationEffect = normalizedSource.slice(
    locationEffectStart,
    locationEffectEnd,
  );
  assert.match(locationEffect, /if \(!canSubmitLocation/);
  assert.match(normalizedSource, /shouldPauseManhuntLocationSubmissions\(/);
  assert.match(normalizedSource, /serverNow/);
  assert.match(
    normalizedSource,
    /manhunt\.freezeState\s*&&\s*freezeRemainingSeconds > 0/,
  );
  assert.match(normalizedSource, /manhunt\.ownTeam === "hunter" \?/);
  assert.match(normalizedSource, /disabled=\{freezePending \|\| !canActivateFreeze\}/);
  assert.match(normalizedSource, /onPress=\{\(\) => void activateFreeze\(\)\}/);
});
