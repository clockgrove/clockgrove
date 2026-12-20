import { openPrivateGames as openHandler } from "../src/private-games.js";
import { openGameStore } from "./private-game-store.js";

type HandlerOptions = Parameters<typeof openHandler>[0];

/** The local world's private games, kept in `directory` across server restarts. */
export function openPrivateGames(
  options: Omit<HandlerOptions, "store" | "guest" | "environment"> & {
    directory: string;
    now: () => number;
  },
) {
  const { directory, now, ...rest } = options;
  const store = openGameStore(directory, now);
  const games = openHandler({
    ...rest,
    store,
    guest: { issuer: "urn:clockgrove:private-games", audience: "clockgrove-local" },
    environment: "local",
  });
  return {
    ...games,
    async close() {
      store.close();
      await games.close();
    },
  };
}
