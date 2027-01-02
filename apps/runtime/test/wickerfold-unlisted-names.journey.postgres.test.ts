// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: Wickerfold guests who claim, trade with each other and with a grower, and read their
//   plot, read no name or report line holding an id when the visitor policy leaves the plot's
//   things, their own holder and the grower unlisted.
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { writeQuietWickerfold } from "../../../packages/simulator/test/fixtures/quiet-wickerfold.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { advanceWickerfold, HAWTHORN, HOUR, STILE, serving } from "./wickerfold-world.js";

// Wickerfold with the Stile and Hawthorn beds' crop, can and basket, and Bettany, left out of the
// visitor policy's entities: visitors are shown none of them, so nothing they read may name one. The
// well is hidden until a visitor feels for it.
const UNLISTED = [
  "wick.crop-green-1",
  "wick.can-green-1",
  "wick.basket-green-1",
  "wick.crop-green-2",
  "wick.can-green-2",
  "wick.basket-green-2",
  "wick.bettany",
];

/** Copies Wickerfold into `directory`, its visitor policy without the `UNLISTED` entities. */
async function unlistedPack(directory: string) {
  const pack = path.join(directory, "pack");
  await writeQuietWickerfold(pack);
  const policyPath = "policies/visitors.json";
  const file = path.join(pack, "resources", policyPath);
  const policy = JSON.parse(await readFile(file, "utf8"));
  const bytes = JSON.stringify({
    ...policy,
    entities: policy.entities
      .filter((entry: { id: string }) => !UNLISTED.includes(entry.id))
      .map((entry: { id: string }) =>
        entry.id === "wick.well" ? { ...entry, discoverBy: "touch" } : entry,
      ),
  });
  await writeFile(file, bytes);
  const manifestFile = path.join(pack, "manifest.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  manifest.policies.find((entry: { path: string }) => entry.path === policyPath).sha256 =
    createHash("sha256").update(bytes).digest("hex");
  await writeFile(manifestFile, JSON.stringify(manifest));
  const behavior = JSON.parse(
    await readFile(path.join(pack, "resources", "policies", "behavior.json"), "utf8"),
  );
  // Every object and actor id of the world, and every plot's.
  const ids: string[] = [
    ...manifest.actors.map((entry: { id: string }) => entry.id),
    ...(behavior.policy ?? behavior).plots.entries.map((entry: { id: string }) => entry.id),
  ];
  return { pack, ids };
}

/** Every `name` value in `value`, at any depth. */
function namesIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(namesIn);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, entry]) =>
    key === "name" && typeof entry === "string" ? [entry] : namesIn(entry),
  );
}

it("never names an id to Wickerfold guests trading things the visitor policy does not list", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "wickerfold-unlisted-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const { pack, ids } = await unlistedPack(directory);
  expect(ids).toEqual(expect.arrayContaining([...UNLISTED, STILE, "wick.basket-bettany"]));
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, pack, path.join(directory, "games"));
    await serve("provision", async (world, call) => {
      const done = (text: string) => ({
        status: "committed",
        changeNumber: expect.any(String),
        revision: expect.any(String),
        placeId: "wick.village",
        text,
      });
      const commons = async (token: string, args: Record<string, unknown>) =>
        (await call("action", { token, ...args })).value.outcome;
      const advance = advanceWickerfold(world);
      // Everything a guest reads: its plot, offers and report, every name and line checked.
      const reads: unknown[] = [];
      const read = async (token: string) => {
        const value = (await call("plot", { token })).value;
        reads.push(value);
        return value as {
          plot: { water: number; food: number };
          sources: { id: string }[];
          offers: { id: string; to: { name: string } }[];
          report: { lines: string[] };
        };
      };
      const a = (await call("play_join")).value;
      const b = (await call("play_join")).value;
      const guests = [
        [a, STILE],
        [b, HAWTHORN],
      ] as const;
      for (const [guest, plotId] of guests) {
        expect(await commons(guest.token, { kind: "plot-claim", plotId })).toEqual(
          done(`You claimed the ${plotId === STILE ? "Stile" : "Hawthorn"} bed.`),
        );
        expect(await commons(guest.token, { kind: "plot-water", plotId, quantity: 4 })).toEqual(
          done(`You watered the ${plotId === STILE ? "Stile" : "Hawthorn"} bed with 4 water.`),
        );
      }
      // The hidden well is neither listed nor drawn from by its private id; a barrel is known, and dry.
      expect((await read(a.token)).sources.map((source) => source.id).sort()).toEqual([
        "wick.barrel-lane",
        "wick.barrel-row",
      ]);
      const fill = { kind: "plot-fill", plotId: STILE };
      expect(await commons(a.token, { ...fill, sourceObjectId: "wick.well" })).toEqual({
        status: "refused",
        code: "not-source",
        reason: "That is not a well or barrel you can draw from.",
      });
      expect(await commons(a.token, { ...fill, sourceObjectId: "wick.barrel-lane" })).toMatchObject(
        {
          code: "empty",
        },
      );
      await advance(6 * HOUR);
      for (const [guest, plotId] of guests)
        expect(await commons(guest.token, { kind: "plot-water", plotId, quantity: 4 })).toEqual(
          done(`You watered the ${plotId === STILE ? "Stile" : "Hawthorn"} bed with 4 water.`),
        );
      await advance(13 * HOUR);
      for (const [guest, plotId] of guests)
        expect(await commons(guest.token, { kind: "plot-harvest", plotId, quantity: 3 })).toEqual(
          done(
            `You harvested 3 food and 3 seeds from the ${plotId === STILE ? "Stile" : "Hawthorn"} bed.`,
          ),
        );
      const trade = (token: string, to: string) =>
        commons(token, {
          kind: "trade-offer",
          to,
          give: "food",
          giveQuantity: 1,
          want: "water",
          wantQuantity: 1,
        });
      // A visitor's offer each way, each accepted by the other.
      expect(await trade(a.token, b.personaId)).toEqual(done("You offered 1 food for 1 water."));
      const [toB] = (await read(b.token)).offers;
      expect(await commons(b.token, { kind: "trade-accept", tradeId: toB!.id })).toEqual(
        done("You traded 1 water for 1 food."),
      );
      expect(await trade(b.token, a.personaId)).toEqual(done("You offered 1 food for 1 water."));
      const [toA] = (await read(a.token)).offers;
      expect(await commons(a.token, { kind: "trade-accept", tradeId: toA!.id })).toEqual(
        done("You traded 1 water for 1 food."),
      );
      // An offer to an unlisted grower, who is "Someone" until it answers through its own Talk.
      expect(await trade(a.token, "wick.bettany")).toEqual(done("You offered 1 food for 1 water."));
      const [toBettany] = (await read(a.token)).offers;
      expect(toBettany!.to).toEqual({ id: "wick.bettany", name: "Someone" });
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
      const { sessionId } = decodeConversationSession(
        await post("/v1/runtime/conversations/create", { actorId: "wick.bettany" }),
      );
      const accepted = decodeTalkReceipt(
        await post("/v1/runtime/talk", {
          sessionId,
          messageId: "accept-offer",
          text: `fixture:use world.command ${JSON.stringify({
            type: "trade.accept",
            tradeId: toBettany!.id,
            actorId: "wick.bettany",
            receiveObjectId: "wick.basket-bettany",
          })}`,
        }),
      ).command;
      expect(accepted).toMatchObject({ status: "committed" });

      const told = (await read(a.token)).report.lines.map((line) =>
        line.replace(/^Day \d+ \d\d:\d\d /u, ""),
      );
      await read(b.token);
      expect(told).toEqual(
        expect.arrayContaining([
          "1 food moved from the plot's food to a store out of sight.",
          "1 water moved from a store out of sight to the plot's water.",
          "Someone traded with you.",
        ]),
      );
      const seen = [
        ...reads.flatMap(namesIn),
        ...reads.flatMap((value) => (value as { report: { lines: string[] } }).report.lines),
      ];
      expect(seen.length).toBeGreaterThan(10);
      expect(
        seen.filter((text) => ids.some((id) => text.includes(id))),
        "a name or report line naming an id",
      ).toEqual([]);
    });
  });
});
