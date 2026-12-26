import { shelfMap } from "./humming-cave.js";
import { editVisitorPolicy, writePack } from "./winnability.js";

/** Score a put in the old engine for solver and answer regressions. */
export async function engineShelf() {
  return editVisitorPolicy(await shelfMap(), (policy) => ({
    ...policy,
    game: {
      visitors: { maximum: 2 },
      points: [
        {
          id: "home",
          when: { kind: "put", objectId: "cave.stone", containerId: "cave.shelf" },
        },
      ],
      win: { points: ["home"] },
    },
  }));
}

export async function writeEngineShelf(path: string) {
  await writePack(path, await engineShelf());
}
