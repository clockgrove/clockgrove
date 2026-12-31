// test-tier: 1
// test-seconds: 17
// test-claim: Four sides play on across a handover with holdings visible only to current members.
// test-reason: Exercise separate guest identities through the Worker and durable game state.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { localWorldSource } from "../local/world-pack.js";
import { HAWTHORN, serving, wickerfold } from "./wickerfold-world.js";

async function valleys(directory: string) {
  const pack = path.join(directory, "pack");
  await cp(wickerfold, pack, { recursive: true });
  const read = async (name: string) =>
    decodeResource(await readFile(path.join(pack, name)), name) as any;
  const manifest = await read("manifest.json");
  const file = "resources/policies/visitors.json";
  const policy = await read(file);
  policy.games = [
    {
      id: "valleys",
      name: "Four Valleys",
      about: "Water Hawthorn.",
      players: { min: 4, max: 4 },
      start: { on: "players" },
      sides: ["east", "west", "north", "south"].map((id) => ({
        id,
        name: id,
        capacity: 1,
        holds: id === "north" ? { things: ["wick.well"] } : {},
        onAbandon: { kind: "invite" },
      })),
      endings: [
        {
          id: "watered",
          name: "Watered",
          how: "Water Hawthorn.",
          says: "Hawthorn is watered.",
          when: { is: "amount", thing: "wick.can-green-2", atMost: 9 },
          result: "win",
          others: "loss",
        },
      ],
    },
  ];
  const bytes = encodeResource(policy);
  await writeFile(path.join(pack, file), bytes);
  manifest.policies.find(({ id }: { id: string }) => id === "wick.visitors").sha256 =
    await sha256Hex(bytes);
  const target = path.join(pack, "manifest.json");
  await writeFile(target, encodeResource(manifest));
  await writeFile(target, encodeResource((await localWorldSource(pack, "valleys")).manifest));
  return pack;
}

type Guest = { token: string; personaId: string };

it("hands a valley to an invited guest who plays to the ending", async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "valleys-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const pack = await valleys(directory);
  const worker = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, path.join(directory, "g"));
    await serve("provision", async (_world, call) => {
      const join = async (): Promise<Guest> => (await call("play_join")).value;
      const [north, east, west, south, next] = [
        await join(),
        await join(),
        await join(),
        await join(),
        await join(),
      ];
      const games = async ({ token }: Guest) => (await call("play_games", { token })).value;
      const look = async ({ token }: Guest) => (await call("scene", { token })).value;
      const act = async ({ token }: Guest, kind: string, args: object) => {
        const { value } = await call("action", { token, kind, ...args });
        expect(value.outcome?.status).toBe("committed");
      };
      await act(north, "game-start", { game: "valleys", sideId: "north" });
      const gameId = "game-1";
      const invite = async (who: Guest, guest: Guest, sideId: string) =>
        act(who, "game-invite", { gameId, personaId: guest.personaId, sideId });
      for (const [guest, id] of [
        [west, "west"],
        [east, "east"],
        [south, "south"],
      ] as const) {
        await invite(north, guest, id);
        expect((await games(guest)).invitations).toMatchObject([{ id: gameId, sideId: id }]);
        await act(guest, "game-join", { gameId });
      }
      const holding = { things: ["wick.well"] };
      const northSide = { id: "north", name: "north", capacity: 1 };
      expect((await games(north)).playing[0].sides[2]).toEqual({ ...northSide, holds: holding });
      expect((await games(east)).playing[0].sides[2]).toEqual(northSide);
      const well = async (who: Guest) =>
        (await look(who)).owners.find(({ id }: { id: string }) => id === "wick.well");
      expect(await well(north)).toMatchObject({ allowed: true });
      const other = await well(east);
      expect(other).toMatchObject({ whose: "a side in a game" });
      expect(other).not.toHaveProperty("allowed");
      await act(north, "game-give-up", { gameId });
      expect((await games(north)).playing).toEqual([]);
      expect(await well(north)).not.toHaveProperty("allowed");
      expect((await games(east)).playing[0].sides[2].departure.effect).toBe("invite");
      await invite(east, next, "north");
      expect((await games(west)).playing[0].invited).toEqual([]);
      const offered = await games(next);
      expect(offered.invitations).toMatchObject([{ id: gameId, sideId: "north" }]);
      // The well is visible in the room and may be offered for examination.
      const { time, may, ...gameState } = offered;
      expect(JSON.stringify(gameState)).not.toContain("wick.well");
      expect(await well(next)).not.toHaveProperty("allowed");
      await act(next, "game-join", { gameId });
      const resumed = (await games(next)).playing[0];
      expect(resumed).toMatchObject({ id: gameId, status: "playing" });
      expect(resumed.sides[2].holds).toEqual(holding);
      expect(await well(next)).toMatchObject({ allowed: true });
      await act(next, "plot-claim", { plotId: HAWTHORN });
      await act(next, "plot-water", { plotId: HAWTHORN, quantity: 1 });
      expect((await games(next)).ended[0]).toMatchObject({ id: gameId, ending: "watered" });
      expect((await games(north)).ended).toEqual([]);
    });
  });
});
