// test-tier: 0
// test-seconds: 20
// test-claim: In a live world Wickerfold's AI growers, each through its own Talk, let a neighbour plant,
//  clear and replant a spoiled plot, water, and refill a can from the barrel that goes down as much
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { writeQuietWickerfold } from "../../../packages/simulator/test/fixtures/quiet-wickerfold.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import {
  bundleLocalWorker,
  type LocalDatabaseFixture,
  type LocalWorldReady,
} from "../local/world.js";
import { HOUR, STILE, serving } from "./wickerfold-world.js";

/** Has `actor` propose `command` through its own Talk, as a member asks it to. */
function talking(world: LocalWorldReady) {
  const post = async (route: string, fields: object) => {
    const response = await fetch(`${world.origin}${route}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${world.player.credential}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ version: 1, ...world.scope, ...fields }),
    });
    const body = await response.json();
    if (response.status !== 200)
      throw new Error(`${route} ${response.status} ${JSON.stringify(body)}`);
    return body;
  };
  const sessions = new Map<string, string>();
  return async (actorId: string, key: string, type: string, fields: object) => {
    if (!sessions.has(actorId))
      sessions.set(
        actorId,
        decodeConversationSession(await post("/v1/runtime/conversations/create", { actorId }))
          .sessionId,
      );
    const { command } = decodeTalkReceipt(
      await post("/v1/runtime/talk", {
        sessionId: sessions.get(actorId),
        messageId: key,
        text: `fixture:use world.command ${JSON.stringify({ type, actorId, ...fields })}`,
      }),
    );
    return command?.status === "refused"
      ? `${key} ${command.code}: ${command.summary}`
      : `${key} ${command?.status}`;
  };
}

it("lets Wickerfold's AI growers clear, replant and refill through their own Talk", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-growers-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workerScript = bundleLocalWorker(directory);
  // Growers with no working day, so only what the test sends happens.
  const merrows = { kind: "character", objectId: "wick.merrow" };
  const pack = writeQuietWickerfold(path.join(directory, "pack"), {
    commands: ["object.allow"],
    policy: {
      ownership: {
        schemaVersion: 1,
        belongings: [{ objectId: "wick.can-merrow", owner: merrows }],
      },
    },
  });
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, await pack, path.join(directory, "games"));
    await serve("provision", async (world, call) => {
      const advance = async (throughMs: number) => {
        const response = await fetch(world.clock.advance, {
          method: "POST",
          headers: {
            authorization: `Bearer ${world.owner.credential}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ...world.scope, throughMs }),
        });
        expect(await response.json()).toMatchObject({ complete: true });
      };
      // A guest holding a plot reads how much water the barrels hold.
      const { token } = (await call("shared_join")).value;
      await call("shared_commons", { token, kind: "plot-claim", plotId: STILE });
      const laneWater = async () =>
        (
          (await call("shared_plot", { token })).value.sources as { id: string; water: number }[]
        ).find((source) => source.id === "wick.barrel-lane")!.water;

      // Left alone, Bettany's bed grows on rain and has spoiled by day twelve. She allows Corwin to
      // plant it, clears it herself, and he plants its starting seed.
      await advance(288 * HOUR);
      const talk = talking(world);
      const bed = { plotId: "wick.plot-bettany" };
      const allow = { ...bed, granteeActorId: "wick.corwin", uses: ["plant"] };
      expect([
        await talk("wick.corwin", "not-yet", "plot.plant", bed),
        await talk("wick.bettany", "allow", "plot.grant", allow),
        await talk("wick.bettany", "occupied", "plot.plant", bed),
        await talk("wick.bettany", "clear", "plot.clear", bed),
        await talk("wick.corwin", "plant", "plot.plant", bed),
      ]).toEqual([
        "not-yet precondition_failed: World command refused: Plot Bettany's quickcress plot on Lantern Lane belongs to wick.bettany, who has not allowed you to plant it.",
        "allow committed",
        "occupied precondition_failed: World command refused: Plot Bettany's quickcress plot on Lantern Lane belongs to wick.bettany; it already has a crop, so clear it before planting.",
        "clear committed",
        "plant committed",
      ]);

      // Merrow, beside the Lantern Lane barrel, waters by one through Talk and refills.
      const merrow = { plotId: "wick.plot-merrow", fromObjectId: "wick.can-merrow" };
      const draw = { sourceObjectId: "wick.barrel-lane", vesselObjectId: "wick.can-merrow" };
      const lane = await laneWater();
      expect([
        await talk("wick.merrow", "full", "water.draw", draw),
        await talk("wick.merrow", "water", "plot.water", merrow),
        await talk("wick.merrow", "draw", "water.draw", draw),
      ]).toEqual([
        "full precondition_failed: World command refused: wick.can-merrow is already full.",
        "water committed",
        "draw committed",
      ]);
      expect(await laneWater()).toBe(lane - 1);

      // The can is Merrow's, who alone says who else may do as they like with it.
      const lend = {
        objectId: "wick.can-merrow",
        to: { kind: "character", objectId: "wick.corwin" },
        allowed: true,
      };
      expect([
        await talk("wick.corwin", "help-oneself", "object.allow", lend),
        await talk("wick.merrow", "lend", "object.allow", lend),
      ]).toEqual([
        "help-oneself precondition_failed: World command refused: Only whoever owns a thing says who else may do as they like with it.",
        "lend committed",
      ]);
    });
  });
});
