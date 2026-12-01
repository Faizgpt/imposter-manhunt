import type { ReconnectPayload } from "@impostor/api";

export const RECONNECT_SESSION_KEY = "impostor.reconnectSession";

export interface ReconnectSessionStorage {
  getItemAsync(key: string): Promise<string | null>;
  deleteItemAsync(key: string): Promise<void>;
}

export async function clearStoredReconnectSessionIfMatches(
  storage: ReconnectSessionStorage,
  expected: ReconnectPayload,
): Promise<boolean> {
  const storedValue = await storage.getItemAsync(RECONNECT_SESSION_KEY);
  if (storedValue === null) {
    return false;
  }

  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(storedValue);
  } catch {
    return false;
  }

  if (!isMatchingReconnectPayload(parsedValue, expected)) {
    return false;
  }

  await storage.deleteItemAsync(RECONNECT_SESSION_KEY);
  return true;
}

function isMatchingReconnectPayload(
  value: unknown,
  expected: ReconnectPayload,
): value is ReconnectPayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return (
    candidate.roomCode === expected.roomCode &&
    candidate.playerId === expected.playerId &&
    candidate.reconnectToken === expected.reconnectToken
  );
}
