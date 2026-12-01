import type {
  ManhuntBoundary,
  ManhuntCountdownCancelledPayload,
} from "@impostor/api";

export interface ManhuntBoundaryCacheState {
  roomCode: string | null;
  boundary: ManhuntBoundary | null;
}

export function clearBoundaryAfterCountdownCancellation(
  state: ManhuntBoundaryCacheState,
  roomCode: string,
  sessionId: string,
  cancellation: ManhuntCountdownCancelledPayload,
): ManhuntBoundaryCacheState {
  if (
    state.roomCode !== roomCode ||
    cancellation.roomCode !== roomCode ||
    cancellation.sessionId !== sessionId
  ) {
    return state;
  }
  return { roomCode, boundary: null };
}
