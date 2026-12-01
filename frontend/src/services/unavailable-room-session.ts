import type { ReconnectPayload } from "@impostor/api";
import { getPublicRoom, isRoomUnavailableError } from "./room-rest";
import { useClassicGameStore } from "../store/classic-game-store";
import { useManhuntGameStore } from "../store/manhunt-game-store";
import { useRoomStore } from "../store/room-store";
import { resetImpostorGameStores } from "../store/reset-impostor-game-stores";
import { useWordGameStore } from "../store/word-game-store";

export type UnavailableRoomCleanupResult =
  | "cleared"
  | "superseded"
  | "stale"
  | "available"
  | "unconfirmed"
  | "invalid_credentials";

type ClearReconnectSession = (
  expected: ReconnectPayload,
) => Promise<boolean>;

export function getLobbyRecoveryNotice(params: {
  unavailable?: string;
  reconnectError?: string;
}): "unavailable" | "credentials" | null {
  if (params.unavailable === "1") {
    return "unavailable";
  }
  return params.reconnectError === "credentials" ? "credentials" : null;
}

export async function probeAndClearUnavailableRoomSession(
  expected: ReconnectPayload,
  clearCredentials: ClearReconnectSession,
): Promise<UnavailableRoomCleanupResult> {
  try {
    await getPublicRoom(expected.roomCode);
    return "available";
  } catch (error) {
    if (!isRoomUnavailableError(error)) {
      return "unconfirmed";
    }

    return clearUnavailableRoomSession(expected, clearCredentials);
  }
}

export async function resolveReconnectFailure(
  expected: ReconnectPayload,
  errorCode: string,
  clearCredentials: ClearReconnectSession,
): Promise<UnavailableRoomCleanupResult> {
  const outcome = await probeAndClearUnavailableRoomSession(
    expected,
    clearCredentials,
  );
  if (
    outcome === "cleared" ||
    outcome === "stale" ||
    outcome === "superseded"
  ) {
    return outcome;
  }
  return errorCode === "NOT_AUTHORIZED" ? "invalid_credentials" : outcome;
}

export async function clearUnavailableRoomFromLookupError(
  error: unknown,
  expected: ReconnectPayload,
  clearCredentials: ClearReconnectSession,
): Promise<UnavailableRoomCleanupResult> {
  if (!isRoomUnavailableError(error)) {
    return "unconfirmed";
  }

  return clearUnavailableRoomSession(expected, clearCredentials);
}

async function clearUnavailableRoomSession(
  expected: ReconnectPayload,
  clearCredentials: ClearReconnectSession,
): Promise<UnavailableRoomCleanupResult> {
  if (hasUnrelatedSession(expected)) {
    return "superseded";
  }
  if (!(await clearCredentials(expected))) {
    return "stale";
  }

  if (hasUnrelatedSession(expected)) {
    return "superseded";
  }

  const roomState = useRoomStore.getState();
  const roomMatches =
    roomState.room?.code === expected.roomCode &&
    roomState.playerId === expected.playerId;
  const classicSession = useClassicGameStore.getState().session;
  const wordSession = useWordGameStore.getState().session;
  const manhuntSession = useManhuntGameStore.getState().session;

  if (roomMatches) {
    useRoomStore.getState().clearSession();
  }
  if (
    roomMatches ||
    classicSession?.roomCode === expected.roomCode ||
    wordSession?.roomCode === expected.roomCode
  ) {
    resetImpostorGameStores(expected.roomCode);
  }
  if (
    manhuntSession?.roomCode === expected.roomCode ||
    (roomMatches && manhuntSession === null)
  ) {
    useManhuntGameStore.getState().reset();
  }

  return "cleared";
}

function hasUnrelatedSession(expected: ReconnectPayload): boolean {
  const roomState = useRoomStore.getState();
  const classicSession = useClassicGameStore.getState().session;
  const wordSession = useWordGameStore.getState().session;
  const manhuntSession = useManhuntGameStore.getState().session;
  const roomMatches =
    roomState.room?.code === expected.roomCode &&
    roomState.playerId === expected.playerId;
  return (
    (roomState.room !== null && !roomMatches) ||
    (classicSession !== null &&
      classicSession.roomCode !== expected.roomCode) ||
    (wordSession !== null && wordSession.roomCode !== expected.roomCode) ||
    (manhuntSession !== null && manhuntSession.roomCode !== expected.roomCode)
  );
}

export function navigateHomeFromRecoveryNotice(
  navigateHome: () => void,
): void {
  navigateHome();
}
