// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 1
// test-claim: Guest search sends only visible brought ids through 256 and rechecks even earlier
//  matches after the index waits, including for room filters and world-wide searches.
import type { ObjectId, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import type { WorldState } from "@clockgrove/domain";
import { broughtItem, emptyVisitorSenses } from "@clockgrove/kernel";
import { expect, it } from "vitest";
import { mover } from "../../kernel/test/spatial.scenario.js";
import { type MediaSearchView, searchVisitorMedia } from "../src/index.js";

const hall = "hall" as SpaceId;
const yard = "yard" as SpaceId;
const dark = "dark" as SpaceId;
const label = (id: string) => ({ id, name: id, description: id });
const ids = (size: number) => Array.from({ length: size }, (_, i) => `item${i}`);

function view(size: number, phase = 0): MediaSearchView {
  const objects = [...ids(size), "remote", "memo", "hidden"];
  const entities = [...objects, "chest", "authored"]
    .filter((id) => !(phase && id === "item2"))
    .map((id) => {
      const inside =
        id === "hidden" || (phase && id === "item0") || (phase === 2 && id === "item3");
      return mover(id, [0n, 0n], {
        spaceId: id === "memo" ? dark : id === "remote" || (phase && id === "item1") ? yard : hall,
        ...(inside && {
          containment: { kind: "object", capacity: 1, containerId: "chest" as ObjectId },
        }),
      });
    });
  return {
    room: hall,
    visitor: { personaId: "guest" as WorldPersonaId, senses: emptyVisitorSenses },
    current: { state: { entities } as unknown as WorldState, possessions: [] },
    policy: {
      entrySpaceId: hall,
      spaces: [hall, yard, dark].map((id) => ({ ...label(id), exits: [], dark: id === dark })),
      entities: [
        label("chest"),
        { ...label("authored"), media: { kind: "photograph", description: "dog" } },
      ],
      brought: objects.map((id) => ({
        ...broughtItem(undefined, {
          objectId: id as ObjectId,
          mediaId: id,
          mediaKind: id === "item4" || id === "memo" ? "sound" : "photo",
        }),
        ...(id === "item4" && { discoverBy: "listen" as const }),
      })),
    },
  };
}

const hit = (objectId: string) => ({ objectId });
const time = { startMs: 43000, endMs: 45100 };

it.each([256, 257])(
  "rechecks hides, moves and deletions across ranked pages with %i visible items",
  async (size) => {
    let phase = 0;
    const result = await searchVisitorMedia(
      "dog",
      async () => view(size, phase),
      async (request) => {
        expect(request).toEqual({
          words: "dog",
          limit: 10,
          filter: size === 256 ? { ids: ids(256) } : { rooms: ["hall"] },
          ...(phase && { cursor: "more" }),
        });
        if (++phase === 1)
          return {
            hits: [
              "hidden",
              "remote",
              "memo",
              "authored",
              "item0",
              "item1",
              "item2",
              "item3",
              "item5",
              "item5",
            ].map(hit),
            nextCursor: "more",
          };
        return { hits: [{ objectId: "item4", time }, hit("item6")] };
      },
    );
    expect(result).toEqual({
      status: "ok",
      message: "These might match, best matches first.",
      candidates: [
        { objectId: "item5", spaceId: "hall", kind: "photograph" },
        { objectId: "item4", spaceId: "hall", kind: "recording", time },
        { objectId: "item6", spaceId: "hall", kind: "photograph" },
      ],
    });
  },
);

it("uses current sight in every open room and reports the new location", async () => {
  let phase = 0;
  const result = await searchVisitorMedia(
    "dog",
    async () => ({ ...view(256, phase), searchEveryRoom: true }),
    async (request) => {
      expect(request.filter).toEqual({ rooms: ["hall", "yard"] });
      phase++;
      return { hits: ["memo", "item0", "item1", "item2", "remote"].map(hit) };
    },
  );
  expect(result.status === "ok" && result.candidates).toEqual([
    { objectId: "item1", spaceId: "yard", kind: "photograph" },
    { objectId: "remote", spaceId: "yard", kind: "photograph" },
  ]);
});

it("gives no evidence of a hidden match in an empty answer or a provider failure", async () => {
  const read = async () => view(1);
  expect(await searchVisitorMedia("dog", read, async () => ({ hits: [hit("hidden")] }))).toEqual({
    status: "ok",
    message: "Nothing matched. Try adding a detail.",
    candidates: [],
  });
  expect(
    await searchVisitorMedia("dog", read, async () => {
      throw new Error("1 hidden");
    }),
  ).toEqual({
    status: "unavailable",
    message: "Media search is unavailable. Try again later.",
  });
});
