import { MANHUNT_EVENTS } from "@impostor/api";
import type { ClientToServerPayloads } from "@impostor/api";
import type { SocketAcknowledgement } from "../services/socket-types";

export interface ManhuntFreezeContext {
  gamePhase: string | null | undefined;
  ownTeam: "hunter" | "runner" | null | undefined;
  freezeAvailable: boolean;
  sessionId: string | null | undefined;
  sessionRoomCode: string | null | undefined;
  roomCode: string | null | undefined;
  assignedPlayerId: string | null | undefined;
  currentPlayerId: string | null | undefined;
  isCaught: boolean;
}

export type ManhuntFreezeRequest = {
  event: typeof MANHUNT_EVENTS.FREEZE;
  payload: ClientToServerPayloads[typeof MANHUNT_EVENTS.FREEZE];
};

interface EligibleFreezeContext {
  roomCode: string;
  sessionId: string;
}

function getEligibleFreezeContext(
  context: ManhuntFreezeContext,
): EligibleFreezeContext | null {
  if (
    context.gamePhase !== "active" ||
    context.ownTeam !== "hunter" ||
    context.freezeAvailable !== true ||
    !context.sessionId ||
    !context.sessionRoomCode ||
    !context.roomCode ||
    context.sessionRoomCode !== context.roomCode ||
    !context.assignedPlayerId ||
    !context.currentPlayerId ||
    context.assignedPlayerId !== context.currentPlayerId ||
    context.isCaught
  ) {
    return null;
  }

  return {
    roomCode: context.roomCode,
    sessionId: context.sessionId,
  };
}

export function canActivateManhuntFreeze(
  context: ManhuntFreezeContext,
): boolean {
  return getEligibleFreezeContext(context) !== null;
}

export interface ActivateManhuntFreezeOptions {
  pendingRef: { current: boolean };
  getContext: () => ManhuntFreezeContext;
  onPendingChange: (pending: boolean) => void;
  createRequestId: () => string;
  send: (
    request: ManhuntFreezeRequest,
  ) => Promise<SocketAcknowledgement<void>>;
  onError: (message: string) => void;
  onSuccess: () => void;
}

export async function activateManhuntFreeze(
  options: ActivateManhuntFreezeOptions,
): Promise<boolean> {
  if (options.pendingRef.current) {
    return false;
  }

  const eligibleContext = getEligibleFreezeContext(options.getContext());
  if (!eligibleContext) {
    return false;
  }

  options.pendingRef.current = true;
  try {
    options.onPendingChange(true);
    const response = await options.send({
      event: MANHUNT_EVENTS.FREEZE,
      payload: {
        roomCode: eligibleContext.roomCode,
        sessionId: eligibleContext.sessionId,
        requestId: options.createRequestId(),
      },
    });
    if (!response.ok) {
      options.onError(response.error.message);
      return false;
    }

    options.onSuccess();
    return true;
  } catch (error) {
    options.onError(
      error instanceof Error ? error.message : "Could not activate Freeze.",
    );
    return false;
  } finally {
    options.pendingRef.current = false;
    options.onPendingChange(false);
  }
}

export function shouldPauseManhuntLocationSubmissions(
  team: "hunter" | "runner" | null,
  freezePhase: "warning" | "frozen" | null | undefined,
  frozenUntil: string | null | undefined,
  serverNow: number,
): boolean {
  if (team !== "runner" || freezePhase !== "frozen" || !frozenUntil) {
    return false;
  }

  const deadline = Date.parse(frozenUntil);
  return Number.isFinite(deadline) && deadline > serverNow;
}
