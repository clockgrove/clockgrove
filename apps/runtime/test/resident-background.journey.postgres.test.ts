// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: Residents answer from their past and seek trusted help over a forced door.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { previewSeedProjection } from "@clockgrove/simulator";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { visitorFixture } from "./visitor-fixture.js";
import { advanceCommand, type DatabaseFixture, withClient } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerJourney,
} from "./world-owner/native-harness.js";

it("answers about the time before play without losing the current request", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "resident-history-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const keeper = "beacon.master",
    hammer = "beacon.hammer";
  if (!isNativeWorldOwnerChild()) {
    const fixture = await buildVisitorWorldSource(true);
    // Talk is scoped to the gallery, the membership's space.
    for (const path of ["actors/master.json", "actors/chest.json"]) {
      const actor = decodeResource(fixture.resources[path]!, path) as Json;
      actor.placement.space.id = "beacon.gallery";
      fixture.resources[path] = encodeResource(actor);
      fixture.manifest.actors.find((entry: Json) => entry.path === path).sha256 = await sha256Hex(
        fixture.resources[path],
      );
    }
    const pack = await editVisitorPolicy(fixture, (policy) => ({
      ...policy,
      livingOnly: true,
      entities: policy.entities.map((entity) =>
        entity.id !== keeper
          ? entity
          : {
              ...entity,
              manner: {
                knew: [
                  {
                    question: "Who lit the first lamp?",
                    answer: "My sister lit it before the flood.",
                  },
                ],
                promise: { want: hammer, ask: "Bring me the hammer.", kept: "Thank you." },
              },
            },
      ),
    }));
    await writePack(directory, pack);
  }
  await runNativeWorldOwnerJourney(directory, async (owner) => {
    const { sql, scope } = owner;
    await sql(`UPDATE clockgrove.world_memberships SET roles=array_append(roles,'world-guest'),
 grants=ARRAY(SELECT DISTINCT unnest(grants||ARRAY['runtime:world-observe','runtime:world-command'])),
 privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation"]}'`);
    const act = async (key: string, type: string, fields: object) => {
      const result = await owner.submit({
        ...advanceCommand(
          owner.world,
          key,
          0n,
          BigInt(await sql("SELECT revision FROM clockgrove.partition_states")),
        ),
        type,
        payload: { schemaVersion: 1, ...fields },
      });
      expect(result.status, key + JSON.stringify(result.body)).toBe(200);
    };
    const talk = async (messageId: string, text: string) => {
      const result = await owner.request("/v1/runtime/guests/talk", {
        version: 1,
        ...scope,
        actorId: keeper,
        messageId,
        text,
      });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return (result.body as { reply: { text: string } }).reply.text;
    };
    await act("join", "visitor.join", { name: "Ada" });
    await act("take", "visitor.mobility", { action: { kind: "pickup", objectId: hammer } });
    await act("carry", "visitor.move", { exit: "north" });
    expect(await talk("past", "Who lit the first lamp?")).toBe(
      "My sister lit it before the flood.",
    );
    expect(await talk("now", "What do you need?")).toBe("Bring me the hammer.");
  });
});

it.each([
  {
    helper: 8000,
    teller: 8000,
    events: "character.called,character.arrived,social.told,social.told",
    account: "told|beacon.master|reader-persona",
  },
  // The keeper calls the friend they trust, however little that friend trusts them.
  {
    helper: 1000,
    teller: 8000,
    events: "character.called,character.arrived,social.told,social.told",
    account: "told|beacon.master|reader-persona",
  },
  { helper: 8000, teller: 1000, events: "", account: "" },
])(
  "responds to a forced home when the friend trusts the keeper $helper and the keeper trusts them $teller",
  async ({ helper, teller, events, account }) => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const keeper = "beacon.master",
        pilot = "beacon.pilot";
      const { submit, sql, target, route } = await visitorFixture(
        fixture,
        "sight",
        undefined,
        true,
        async (source) => {
          const { manifest, resources } = source;
          const read = (path: string) => decodeResource(resources[path]!, path) as Json;
          const put = async (path: string, value: object) => {
            const bytes = encodeResource(value);
            resources[path] = bytes;
            [...manifest.policies, ...manifest.archetypes].find((e) => e.path === path).sha256 =
              await sha256Hex(bytes);
          };
          await put("archetypes/pilot.json", {
            ...read("archetypes/pilot.json"),
            traits: read("archetypes/keeper.json").traits,
          });
          const behavior = read("policies/behavior.json");
          behavior.policy.ownership = {
            schemaVersion: 1,
            open: ["beacon.hall"],
            belongings: [
              { objectId: "beacon.hammer", owner: { kind: "character", objectId: keeper } },
            ],
          };
          await put("policies/behavior.json", behavior);
          const senses = read("policies/perception.json");
          senses.policy.modalities.push({ modality: "sound", range: 20000 });
          senses.knownSounds = { [pilot]: [keeper] };
          await put("policies/perception.json", senses);
          const visitors = read("policies/visitors.json");
          visitors.livingOnly = true;
          visitors.entities.find((e: Json) => e.id === keeper).manner = {
            home: "beacon.hall",
            trusts: [{ resident: pilot, amount: teller }],
          };
          visitors.entities.find((e: Json) => e.id === pilot).manner = {
            trusts: [{ resident: keeper, amount: helper }],
          };
          visitors.fastenings = [
            {
              id: "gate",
              kind: "lock",
              on: { spaceId: "beacon.hall", exit: "north" },
              withstands: 10,
            },
          ];
          await put("policies/visitors.json", visitors);
          const deeds = "policies/deeds.json";
          manifest.policies.push({ id: "beacon.deeds", path: deeds, version: 1 });
          await put(deeds, {
            type: "clockgrove.deed-policy",
            schemaVersion: 1,
            encounters: ["fetch", "tell"],
            regard: {
              took: { fear: 0, trust: -100, fadesOverMs: null },
              forced: { fear: 6667, trust: -6667, fadesOverMs: null },
            },
          });
          const seed = await previewSeedProjection(source, { sha256: sha256Hex });
          if (!seed.ok) throw new Error(JSON.stringify(seed.error));
          manifest.expectedSeedProjectionHash = seed.value.actual;
        },
      );
      await submit("join");
      // Only the keeper sees the theft. It alone does not warrant a call for help.
      expect(
        (await submit("take", { kind: "pickup", objectId: "beacon.hammer" }, 0n)).value,
      ).toMatchObject({ status: "committed" });
      const force = await submit("break", { target: "north" }, 1n, undefined, "visitor.force");
      expect(force.value).toMatchObject({ status: "committed", fastening: "forced" });
      expect(force.value).not.toHaveProperty("entry");
      const entry = await sql(
        "SELECT payload->'entry' FROM clockgrove.events WHERE command_id='break' AND event_type='visitor.fastening'",
      );
      expect(JSON.parse(entry || "null")).toMatchObject({
        spaceId: "beacon.hall",
        deed: { kind: "forced", ownerId: keeper },
      });
      const accounts = () =>
        sql(
          `SELECT actor_id,payload->'deed'->>'ownerId',payload->'deed'->'doer'->>'personId' FROM clockgrove.actor_beliefs WHERE payload->'proposition'->>'relation'='forced' ORDER BY actor_id`,
        );
      // The pilot heard the break from next door but saw neither owner nor breaker.
      expect(await accounts()).toBe("beacon.master|beacon.master|reader-persona\nbeacon.pilot||");
      expect(
        (await submit("drop", { kind: "drop", objectId: "beacon.hammer" }, 2n)).value,
      ).toMatchObject({ status: "committed" });
      expect(
        await sql(
          "SELECT string_agg(event_type,',' ORDER BY partition_sequence) FROM clockgrove.events WHERE event_type IN ('character.called','character.arrived','social.told')",
        ),
      ).toBe(events);
      expect(
        await sql(
          "SELECT payload->'deed'->>'source',payload->'deed'->>'tellerId',payload->'deed'->'doer'->>'personId' FROM clockgrove.actor_beliefs WHERE actor_id='beacon.pilot' AND payload->'proposition'->>'relation'='took'",
        ),
      ).toBe(account);
      // Hearing the break never told the pilot who did it. Only a trusted account does.
      expect(
        await sql(
          "SELECT payload->'deed'->>'source',payload->'deed'->'doer'->>'source',payload->'deed'->'doer'->>'tellerId',payload->'deed'->'doer'->>'personId' FROM clockgrove.actor_beliefs WHERE actor_id='beacon.pilot' AND payload->'proposition'->>'relation'='forced'",
        ),
      ).toBe(account ? `heard|${account}` : "heard|||");
      await expectHistoryReplayInert({
        sql,
        scope: { ...target, ...route },
        withSqlClient: (read) => withClient(fixture.environment, read),
      });
    });
  },
);
