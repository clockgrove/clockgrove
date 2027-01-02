import type { VisitorMap } from "./map.js";

/** The placement itself seals the deposit, even after the game ends. */
export function bankPlacement(policy: VisitorMap, thing: string, container: string | undefined) {
  return (
    container !== undefined &&
    policy.games?.some((game) =>
      game.score?.points.some(
        ({ bank, when }) =>
          bank &&
          when.is === "thing-inside" &&
          when.thing === thing &&
          when.container === container,
      ),
    )
  );
}
