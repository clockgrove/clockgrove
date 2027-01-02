// test-tier: 1
// test-seconds: 21
// test-claim: Four guests receive private starts, only Jo can open the ferry, and late arrivals follow pack rules.
// test-reason: Check guest isolation, actual use, private journal replay and seeded admissions across Worker requests.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { localWorldSource } from "../local/world-pack.js";
import { guestScope, poster } from "./guest-shared-world.js";
import { serving, wickerfold } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

const jo = {
  id: "one",
  body: "visitor",
  place: "wick.village",
  held: ["wick.basket-green-1"],
  amounts: [{ thing: "wick.can-green-1", quantity: 10 }],
  knowHow: ["knot"],
  beliefs: ["The tide turns at noon."],
  holding: { id: "keeper", name: "Boat keeper" },
};
const toolId = "wick.can-green-2";
const targetId = "wick.well";

async function ferry(directory: string) {
  const pack = path.join(directory, "pack");
  await cp(wickerfold, pack, { recursive: true });
  const read = async (name: string) =>
    decodeResource(await readFile(path.join(pack, name)), name) as any;
  const manifest = await read("manifest.json");
  const file = "resources/policies/visitors.json";
  const policy = await read(file);
  const id = "wick.wharf";
  const village = await read("resources/spaces/village.json");
  const wharf = encodeResource({
    ...village,
    id,
    frame: { ...village.frame, frameId: id },
    regions: [{ ...village.regions[0], frameId: id, regionId: id }],
  });
  await writeFile(path.join(pack, "resources/spaces/wharf.json"), wharf);
  manifest.spaces.push({
    id,
    path: "spaces/wharf.json",
    version: 1,
    sha256: await sha256Hex(wharf),
  });
  policy.spaces[0].exits.push({ name: "east", to: id, destinationLesson: "knot" });
  policy.spaces.push({
    id,
    name: "Wharf",
    description: "Catch the ferry.",
    exits: [{ name: "west", to: "wick.village" }],
  });
  manifest.randomStreams.push({ ...manifest.randomStreams[0], name: "wheel" });
  const type = "clockgrove.physics";
  manifest.components.push({ type, version: 1 });
  for (const name of ["can", "well"]) {
    const resource = `archetypes/${name}.json`;
    const location = `resources/${resource}`;
    const item = await read(location);
    item.components[type] = {
      type,
      version: 1,
      state: { movable: true, mass: 500, material: "steel", breakable: false, shape: "box" },
    };
    const bytes = encodeResource(item);
    await writeFile(path.join(pack, location), bytes);
    manifest.archetypes.find((row: { path: string }) => row.path === resource).sha256 =
      await sha256Hex(bytes);
  }
  const entity = (id: string) => policy.entities.find((one: { id: string }) => one.id === id);
  entity(toolId).toolUses = ["open"];
  Object.assign(entity(targetId), { targetUses: ["open"], visitorUses: ["open"] });
  policy.knowHow = [{ id: "knot", name: "Ferry knot", opens: [{ use: "open", targetId }] }];
  const game = (id: string, min: number, starts: object) => ({
    id,
    name: id,
    about: "Catch the ferry.",
    players: { min, max: 5 },
    start: { on: "players" },
    starts,
    endings: [
      {
        id: "watered",
        name: "Watered",
        how: "Water the garden.",
        says: "The garden is watered.",
        when: { is: "amount", thing: toolId, atMost: 9 },
        result: "win",
        others: "loss",
      },
    ],
  });
  const late = { refuse: "The ferry has left." };
  const pair = [{ id: "a" }, { id: "b" }];
  policy.games = [
    game("ferry", 4, {
      allocation: { by: "order" },
      initial: [jo, { id: "two" }, { id: "three" }, { id: "four" }],
      late,
    }),
    game("choice", 2, {
      allocation: { by: "choice" },
      initial: pair,
      late: { reserved: [{ id: "reserve", place: id, held: ["wick.basket-green-3"] }] },
    }),
    game("draw", 2, { allocation: { by: "seeded", stream: "wheel" }, initial: pair, late }),
  ];
  const bytes = encodeResource(policy);
  await writeFile(path.join(pack, file), bytes);
  manifest.policies.find(({ id }: { id: string }) => id === "wick.visitors").sha256 =
    await sha256Hex(bytes);
  const target = path.join(pack, "manifest.json");
  await writeFile(target, encodeResource(manifest));
  await writeFile(target, encodeResource((await localWorldSource(pack, "ferry")).manifest));
  return pack;
}

type Guest = { token: string; personaId: string };

it("gives four players different starts and Jo alone the ferry knot", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ferry-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const pack = await ferry(directory);
  const worker = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, path.join(directory, "g"));
    await serve("provision", async (world, call) => {
      const join = async (): Promise<Guest> => (await call("play_join")).value;
      const captain = await join();
      const others = await Promise.all([join(), join(), join()]);
      const late = await join();
      const games = async ({ token }: Guest) => (await call("play_games", { token })).value;
      const look = async ({ token }: Guest) => (await call("scene", { token })).value;
      const act = async ({ token }: Guest, kind: string, args: object) => {
        const { outcome } = (await call("action", { token, kind, ...args })).value;
        return outcome;
      };
      const play = async (guest: Guest, kind: string, args: object) =>
        expect(await act(guest, kind, args)).toMatchObject({ status: "committed" });
      const invite = (guest: Guest, gameId: string) =>
        play(captain, "game-invite", { gameId, personaId: guest.personaId });
      const open = async ({ token }: Guest) =>
        (await call("use", { token, toolId, targetId, use: "open" })).value.outcome;
      await play(captain, "game-start", { game: "ferry" });
      const gameId = "game-1";
      for (const guest of others) {
        await invite(guest, gameId);
        await play(guest, "game-join", { gameId });
      }
      const [captainGames, own] = await Promise.all([games(captain), look(captain)]);
      expect(captainGames.playing[0].start).toEqual(jo);
      expect(own.exits).toContainEqual({ id: "east", name: "Wharf", to: "wick.wharf" });
      expect(own.knowHow).toEqual([{ id: "knot", name: "Ferry knot" }]);
      expect(own.inventory.sort()).toEqual(["wick.basket-green-1", "wick.can-green-1"]);
      for (const [index, guest] of others.entries()) {
        const [view, other] = await Promise.all([games(guest), look(guest)]);
        expect(view.playing[0].start).toEqual({
          body: "visitor",
          id: ["two", "three", "four"][index],
        });
        expect(JSON.stringify(view)).not.toMatch(/Boat keeper|The tide|knot|assignments/);

        expect(other.knowHow).toEqual([]);
        expect(other.exits).toContainEqual({ id: "east" });
        expect(await open(guest)).toMatchObject({ code: "know-how" });
      }
      expect(await open(captain)).toMatchObject({ status: "committed" });
      await invite(late, gameId);
      expect(await act(late, "game-join", { gameId })).toMatchObject({
        code: "start-unavailable",
        reason: "The ferry has left.",
      });
      const second = others[0]!;
      expect((await games(captain)).mayStart).toContainEqual(
        expect.objectContaining({ id: "choice", startIds: ["a", "b"] }),
      );
      expect(await act(captain, "game-start", { game: "choice" })).toMatchObject({
        code: "start-unavailable",
      });
      await play(captain, "game-start", { game: "choice", startId: "b" });
      const choice = { gameId: "game-2" };
      await invite(second, choice.gameId);
      expect((await games(second)).invitations[0].startIds).toEqual(["a"]);
      expect(await act(second, "game-join", { ...choice, startId: "b" })).toMatchObject({
        code: "start-unavailable",
      });
      await play(second, "game-join", { ...choice, startId: "a" });
      expect((await games(captain)).playing[1].start).toEqual({ body: "visitor", id: "b" });
      await invite(late, choice.gameId);
      await play(late, "game-join", choice);
      const [lateGames, lateLook] = await Promise.all([games(late), look(late)]);
      expect(lateGames.playing[0].start).toEqual({
        body: "visitor",
        id: "reserve",
        place: "wick.wharf",
        held: ["wick.basket-green-3"],
      });
      expect(lateLook).toMatchObject({
        place: { id: "wick.wharf" },
        inventory: ["wick.basket-green-3"],
      });
      const placed = await truthOf(fixture)(
        `SELECT value FROM clockgrove.partition_state_rows
           WHERE collection='visitor' AND row_key::jsonb->>2='${late.personaId}'`,
      );
      expect(decodeCanonicalNode(JSON.parse(placed))).toMatchObject({
        places: [
          { spaceId: "wick.village" },
          {
            spaceId: "wick.wharf",
            name: "Wharf",
            light: "ambient",
            exits: [{ name: "west", to: "wick.village" }],
          },
        ],
      });
      await play(captain, "game-start", { game: "draw" });
      await invite(second, "game-3");
      await play(second, "game-join", { gameId: "game-3" });
      const drawn = async (guest: Guest) => (await games(guest)).playing[2].start.id;
      // The wheel starts at [-1,5,-6,7]. Its first draw is 12, swapping the pair.
      expect(await Promise.all([drawn(captain), drawn(second)])).toEqual(["b", "a"]);
      const at = await guestScope(world.origin, captain.token);
      const post = poster(world.origin);
      const journal = async (body: object) =>
        (
          await post(
            "/v1/runtime/journal",
            { schemaVersion: 1, ...at, ...body },
            world.owner.credential,
          )
        ).json() as Promise<Record<string, unknown>>;
      const { journalHead } = await journal({});
      expect((await journal({ replayTo: journalHead })).replay).toMatchObject({
        status: "replayed",
        matchesLive: true,
      });
    });
  });
});
