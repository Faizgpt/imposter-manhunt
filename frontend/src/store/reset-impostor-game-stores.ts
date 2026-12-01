import { useClassicGameStore } from "./classic-game-store";
import { useWordGameStore } from "./word-game-store";

export function resetImpostorGameStores(roomCode?: string): void {
  const classic = useClassicGameStore.getState();
  const word = useWordGameStore.getState();
  if (!roomCode || !classic.session || classic.session.roomCode === roomCode) {
    classic.reset();
  }
  if (!roomCode || !word.session || word.session.roomCode === roomCode) {
    word.reset();
  }
}
