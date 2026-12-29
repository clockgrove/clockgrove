import { sweepGameMedia } from "../src/private-game-media.js";
import { openPrivateGames as openHandler } from "../src/private-games.js";
import { openGameStore } from "./private-game-store.js";

type HandlerOptions = Parameters<typeof openHandler>[0];

// Decision: a running local world looks once a minute for games that expired and media cleanup due.
const SWEEP_MS = 60 * 1000;

/** The local world's private games, kept in `directory` across server restarts. */
export function openPrivateGames(
  options: Omit<HandlerOptions, "store" | "guest" | "environment"> & {
    directory: string;
    cleanup?: () => import("../src/private-game-media.js").GameCleanup | undefined;
    now: () => number;
  },
) {
  const { directory, now, ...rest } = options;
  const store = openGameStore(directory, now);
  const games = openHandler({
    ...rest,
    livingConnection: () => options.cleanup?.()?.connect,
    store,
    guest: { issuer: "urn:clockgrove:private-games", audience: "clockgrove-local" },
    environment: "local",
  });
  const { mediaDesk } = options;
  let sweeping: Promise<void> | undefined;
  /** Retires expired games and does the media cleanup due, one sweep at a time. */
  const sweep = () => {
    sweeping ??= (async () => {
      store.expiry();
      const cleanup = options.cleanup?.() ?? mediaDesk?.intake;
      if (cleanup) await sweepGameMedia(store, cleanup);
    })()
      // The next sweep tries again; the store keeps what is left to do.
      .catch(() => undefined)
      // Never before the assignment, as a `finally` inside would be when there is nothing to await.
      .finally(() => {
        sweeping = undefined;
      });
    return sweeping;
  };
  void sweep();
  const timer = setInterval(sweep, SWEEP_MS);
  timer.unref();
  return {
    ...games,
    sweep,
    async close() {
      clearInterval(timer);
      await sweeping;
      store.close();
      await games.close();
    },
  };
}
