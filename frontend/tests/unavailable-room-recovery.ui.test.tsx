import { cleanup, fireEvent, render } from "@testing-library/react-native";
import { afterEach, beforeEach, expect, jest, test } from "@jest/globals";
import LobbyRoute from "../app/lobby";
import type { Room } from "@impostor/api";
import { useClassicGameStore } from "../src/store/classic-game-store";
import { useManhuntGameStore } from "../src/store/manhunt-game-store";
import { useRoomStore } from "../src/store/room-store";
import { useWordGameStore } from "../src/store/word-game-store";
import { getReconnectSession } from "../src/services/player-session";
import { emitWithAcknowledgement } from "../src/services/socket-requests";
import { getSocketClient } from "../src/services/socket-client";

const mockRouterReplace = jest.fn();
let mockRouteParams: Record<string, string> = {};

jest.mock("expo-router", () => ({
  useLocalSearchParams: () => mockRouteParams,
  useRouter: () => ({ replace: mockRouterReplace }),
}));

jest.mock("../src/i18n/use-translation", () => ({
  useTranslation: () => (key: string) =>
    ({
      "lobby.unavailable": "Room unavailable",
      "lobby.gameUnavailable":
        "This game is no longer available. Return home to start or join another.",
      "lobby.backHome": "Back to home",
      "shared.error.reconnectCredentialsInvalid":
        "Reconnect credentials are invalid or expired.",
    })[key] ?? key,
}));

jest.mock("../src/components", () => {
  const React = require("react");
  const { Pressable, Text, View } = require("react-native");
  const component = ({ children }: { children?: React.ReactNode }) =>
    React.createElement(View, null, children);

  return {
    Chip: component,
    HudPanel: component,
    PlayerRow: component,
    Screen: component,
    TopHudBar: component,
    PrimaryButton: ({
      title,
      onPress,
    }: {
      title: string;
      onPress: () => void;
    }) =>
      React.createElement(
        Pressable,
        { accessibilityRole: "button", onPress },
        React.createElement(Text, null, title),
      ),
  };
});

jest.mock("../src/services/player-session", () => ({
  getReconnectSession: jest.fn(),
  clearReconnectSessionIfMatches: jest.fn(),
}));

jest.mock("../src/services/socket-requests", () => ({
  emitWithAcknowledgement: jest.fn(),
}));

jest.mock("../src/services/socket-client", () => ({
  getSocketClient: jest.fn(),
}));

function resetStores() {
  useRoomStore.getState().clearSession();
  useClassicGameStore.getState().reset();
  useWordGameStore.getState().reset();
  useManhuntGameStore.getState().reset();
}

function seedActiveSession() {
  const room = {
    code: "ABCD",
    hostId: "player-a",
    players: [],
    settings: {
      gameMode: "impostor-classic",
      maxPlayers: 8,
      isPrivate: false,
      classicImpostor: {
        impostorCount: 1,
        discussionDurationSeconds: 60,
        votingDurationSeconds: 60,
      },
    },
    gameStatus: "in_progress",
    currentGameId: "classic-game",
    createdAt: "2026-01-01T00:00:00.000Z",
  } satisfies Room;
  const classicSession = {
    id: "classic-game",
    roomCode: "ABCD",
    gameMode: "impostor-classic",
    status: "in_progress",
    startedAt: "2026-01-01T00:00:00.000Z",
    state: {
      phase: "discussion",
      roundNumber: 1,
      votesSubmitted: 0,
      eligibleVoters: 1,
      eliminatedPlayerIds: [],
    },
  } satisfies NonNullable<
    ReturnType<typeof useClassicGameStore.getState>["session"]
  >;
  const wordSession = {
    ...classicSession,
    id: "word-game",
    gameMode: "impostor-word",
  } satisfies NonNullable<
    ReturnType<typeof useWordGameStore.getState>["session"]
  >;
  const manhuntSession = {
    id: "manhunt-game",
    roomCode: "ABCD",
    gameMode: "manhunt",
    status: "in_progress",
    startedAt: "2026-01-01T00:00:00.000Z",
    state: {
      phase: "active",
      settings: { hunterCount: 1 },
      readyPlayerIds: [],
    },
  } satisfies NonNullable<
    ReturnType<typeof useManhuntGameStore.getState>["session"]
  >;

  useRoomStore.setState({
    room,
    playerId: "player-a",
  });
  useClassicGameStore.setState({
    session: classicSession,
  });
  useWordGameStore.setState({
    session: wordSession,
  });
  useManhuntGameStore.setState({
    session: manhuntSession,
  });
}

beforeEach(() => {
  resetStores();
  mockRouteParams = {};
  mockRouterReplace.mockReset();
  jest.mocked(getReconnectSession).mockReset();
  jest.mocked(emitWithAcknowledgement).mockReset();
  jest.mocked(getSocketClient).mockReset();
});

afterEach(async () => {
  await cleanup();
  resetStores();
});

test("unavailable-room screen explains the condition and shows a working Home action", async () => {
  mockRouteParams = { unavailable: "1" };

  const view = await render(<LobbyRoute />);

  expect(view.getByText("Room unavailable")).toBeTruthy();
  expect(
    view.getByText(
      "This game is no longer available. Return home to start or join another.",
    ),
  ).toBeTruthy();
  const homeButton = view.getByRole("button", { name: "Back to home" });
  await fireEvent.press(homeButton);
  expect(mockRouterReplace).toHaveBeenCalledWith({
    pathname: "/",
    params: { unavailable: "1" },
  });
});

test("direct unavailable URL preserves a valid active room and all game sessions", async () => {
  seedActiveSession();
  mockRouteParams = { unavailable: "1" };

  await render(<LobbyRoute />);

  expect(useRoomStore.getState().room?.code).toBe("ABCD");
  expect(useRoomStore.getState().playerId).toBe("player-a");
  expect(useClassicGameStore.getState().session?.id).toBe("classic-game");
  expect(useWordGameStore.getState().session?.id).toBe("word-game");
  expect(useManhuntGameStore.getState().session?.id).toBe("manhunt-game");
  expect(getReconnectSession).not.toHaveBeenCalled();
  expect(emitWithAcknowledgement).not.toHaveBeenCalled();
  expect(getSocketClient).not.toHaveBeenCalled();
});

test("invalid-credentials screen stays distinct and its Home action preserves state", async () => {
  seedActiveSession();
  mockRouteParams = { reconnectError: "credentials" };

  const view = await render(<LobbyRoute />);

  expect(
    view.getByText("Reconnect credentials are invalid or expired."),
  ).toBeTruthy();
  expect(view.queryByText("Room unavailable")).toBeNull();
  await fireEvent.press(view.getByRole("button", { name: "Back to home" }));

  expect(mockRouterReplace).toHaveBeenCalledWith({
    pathname: "/",
    params: { reconnectError: "credentials" },
  });
  expect(useRoomStore.getState().room?.code).toBe("ABCD");
  expect(useRoomStore.getState().playerId).toBe("player-a");
  expect(useClassicGameStore.getState().session?.id).toBe("classic-game");
  expect(useWordGameStore.getState().session?.id).toBe("word-game");
  expect(useManhuntGameStore.getState().session?.id).toBe("manhunt-game");
});
