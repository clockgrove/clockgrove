// test-tier: 1
// test-seconds: 19.4
// test-claim: Both guests win Quiet, but only a lantern lighter who can hear learns Quieting.
// test-reason: The lamp, the sound and the two players' results must agree after the runtime restarts.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { hummingCaveSource } from "../../../packages/simulator/test/fixtures/humming-cave.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { serving } from "./wickerfold-world.js";

const title = "wins Quiet for both guests when the lantern silences the hum in the hut (%s)";
it.for(["with hearing", "without hearing"])(title, async (senses, { onTestFinished }) => {
  const hears = senses === "with hearing";
  const work = await mkdtemp(join(tmpdir(), "quiet-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(work, "pack");
  const thing = "cave.lantern";
  const space = "cave.hut";
  const lesson = {
    id: "quieting",
    name: "Quieting",
    source: "worked-out",
    by: { act: "sound-stopped" },
  };
  const when = { is: "sound-stopped", sound: "hum" };
  const cave = await hummingCaveSource();
  if (!hears)
    cave.manifest.facts = [
      { subject: "visitor", fact: "senses", status: "sealed", value: ["sight", "touch"] },
    ];
  const source = await editVisitorPolicy(cave, (policy) => ({
    ...policy,
    // The guest-together recording walks to the stairs by daylight.
    spaces: policy.spaces.map(({ dark: _, denyEntry: _flood, ...room }) => room),
    knowHow: ["sound-stopped", "sound-returned"].map((kind, i) => ({
      id: i ? "echo" : "quieting",
      name: i ? "Echo" : "Quieting",
      opens: [{ use: "strike", targetId: thing }],
      workedOutBy: { kind, soundId: "hum" },
    })),
    standingSounds: [
      {
        id: "hum",
        spaceId: space,
        radius: 3,
        silentWhenBurningIn: [space],
        description: "A low hum.",
        stopped: "The hum stops.",
        returned: "The hum returns.",
      },
    ],
    games: [
      {
        id: "quiet",
        name: "Quiet",
        about: "Silence the hum in the hut.",
        space,
        start: { on: "world" },
        players: { min: 2, max: 2 },
        score: { name: "Quiet", points: [{ id: "quiet", worth: 1, when }] },
        endings: [
          {
            id: "quiet",
            name: "Quiet",
            how: "Light the lantern in the hut.",
            says: "The hum stops.",
            result: "win",
            others: "win",
            when,
          },
        ],
      },
    ],
  }));
  await writePack(pack, source);
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, join(work, "games"));
    // Both win, but the point is Bo's, who stopped the sound. Ada only heard it stop.
    const players = [0, 1].map((score) => ({ result: "win", score }));
    const ended = [{ ending: "quiet", players }];
    const tokens = await serve("provision", async (_world, call) => {
      const ada = (await call("play_start")).value;
      const bo = (await call("play_join", { invitation: ada.invitation })).value;
      for (const exit of ["mouth", "seep", "stairs"]) {
        const reply = await call("play_act", { token: ada.token, action: { kind: "go", exit } });
        expect(reply.value.outcome).toMatchObject({ status: "committed" });
        expect(reply.value.look.place.id).toBe(`cave.${exit}`);
      }
      expect((await call("play_games", { token: bo.token })).value.ended).toEqual([]);
      const lit = await call("play_act", {
        token: bo.token,
        action: { kind: "light", target: thing },
      });
      expect(lit.value.outcome).toMatchObject({ status: "committed" });
      expect(lit.value.outcome.learned).toEqual(hears ? ["quieting"] : undefined);
      expect(lit.value.look.knowHow).toEqual(hears ? [lesson] : []);
      const heard = (await call("play_look", { token: ada.token })).value;
      expect(heard.look.knowHow).toEqual([]);
      if (hears) expect(heard.perceived).toEqual(["The hum stops."]);
      for (const token of [ada.token, bo.token])
        expect((await call("play_games", { token })).value.ended).toMatchObject(ended);
      return [ada.token, bo.token];
    });
    await serve("resume", async (_world, call) => {
      expect((await call("play_look", { token: tokens[1] })).value.look.knowHow).toEqual(
        hears ? [lesson] : [],
      );
      for (const token of tokens)
        expect((await call("play_games", { token })).value.ended).toMatchObject(ended);
    });
  });
});
