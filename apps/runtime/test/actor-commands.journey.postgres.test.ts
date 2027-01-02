// test-tier: 1
// test-seconds: 29.5
// test-claim: An actor can propose only the commands its world declares
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface): runs after each merge
//   to main.

import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  beliefPolicyOf,
  decodeCanonicalNode,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  perceptionPolicyOf,
  rebuildActorCognition,
  relationshipPolicyOf,
} from "@clockgrove/application";
import {
  decodeConversationSession,
  decodeOpaqueId,
  decodePrivacyCeiling,
  decodeRecordedWhy,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import {
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { decodeStored, storedState } from "./stored-state.js";
import { advanceCommand } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/actor-commands.journey.postgres.test.ts";
const MEMBER = "local-reader-session";
const POLICY = "policies/actor-commands.json";
const TRANSFER = `fixture:use world.command {"type":"resource.transfer","fromObjectId":"fixture.household-water","toObjectId":"fixture.water-bowl","kind":"water"}`;

/** A second test world: the fixture-hall pack with its own actor-command declaration, or none. */
async function world(root: string, name: string, commands?: readonly string[], actorId?: string) {
  const pack = path.join(root, name);
  await cp(path.resolve("worlds/fixture/reference"), pack, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(pack, "manifest.json"), "utf8"));
  if (name === "lead-social") {
    const capability = manifest.capabilities.find(
      (entry: { id: string }) => entry.id === "fixture.speak",
    );
    capability.commands.push(...commands!.map((type) => ({ type, version: 1 })));
  }
  const file = path.join(pack, "resources", POLICY);
  const bytes = JSON.stringify({
    actorId,
    callsPerTurn: 1,
    commands,
    schemaVersion: 1,
    type: "clockgrove.actor-command-policy",
  });
  if (commands === undefined) await rm(file);
  else await writeFile(file, bytes);
  manifest.policies = manifest.policies.flatMap((entry: { path: string }) =>
    entry.path !== POLICY
      ? [entry]
      : commands === undefined
        ? []
        : [{ ...entry, sha256: createHash("sha256").update(bytes).digest("hex") }],
  );
  if (name === "lead-reduced") {
    const file = "policies/perception.json";
    const absolute = path.join(pack, "resources", file);
    const perception = JSON.parse(await readFile(absolute, "utf8"));
    perception.policy.access.push({ effect: "reduce", observerId: "fixture.companion" });
    const bytes = JSON.stringify(perception);
    await writeFile(absolute, bytes);
    const declaration = manifest.policies.find((entry: { path: string }) => entry.path === file);
    declaration.sha256 = createHash("sha256").update(bytes).digest("hex");
  }
  await writeFile(path.join(pack, "manifest.json"), JSON.stringify(manifest));
  return pack;
}

/** Rebuild the witness from the installed policies, birth and ordinary partition journal. */
async function replayWitness(owner: NativeWorldOwner, witness: string) {
  const scope = {
    tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
    worldId: decodeOpaqueId(owner.scope.worldId, "WorldId"),
    timelineId: decodeOpaqueId(owner.scope.timelineId, "TimelineId"),
    partitionId: decodeOpaqueId(
      await owner.sql("SELECT partition_id FROM clockgrove.perception_cursors"),
      "PartitionId",
    ),
  };
  const authorization = {
    tenantId: scope.tenantId,
    principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
    privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: ["public_scene"] }),
  };
  const policies = owner.world.birth.resources
    .filter((r) => r.kind === "policies")
    .map(({ id, version, bytes, path }) => ({ id, version, value: decodeResource(bytes, path) }));
  const perception = perceptionPolicyOf(policies);
  if (!perception) throw new Error("fixture perception policy missing");
  const through = BigInt(
    await owner.sql("SELECT covered_sequence FROM clockgrove.perception_cursors"),
  );
  return owner.withSqlClient((client) =>
    rebuildActorCognition(
      authorization,
      scope,
      perception,
      witness,
      through,
      {
        snapshots: new PostgreSqlSnapshotStore(client),
        artifacts: new PostgreSqlArtifactStore(client),
        birth: new PostgreSqlWorldProvisioningStore(client),
        decodeResource,
        events: new JournalRangeReader(
          new PostgreSqlJournalRangeSource(client, authorization),
          JOURNAL_EVENT_REGISTRY,
        ),
      },
      beliefPolicyOf(policies),
      relationshipPolicyOf(policies),
    ),
  );
}

it.skipIf(isNativeWorldOwnerChild())(
  "owns provider, PostgreSQL and workerd for each world",
  async () => {
    const root = await mkdtemp(path.join(tmpdir(), "actor-commands-"));
    try {
      const packs = [
        await world(root, "transfer", [
          "resource.offer",
          "resource.transfer",
          "social.demonstrate",
        ]),
        await world(root, "lead", ["social.lead"]),
        await world(root, "lead-social", [
          "social.invite",
          "social.follow",
          "social.wait",
          "social.refuse",
          "social.promise",
          "social.promise-keep",
          "social.promise-break",
        ]),
        await world(root, "lead-reduced", ["social.lead"]),
        await world(root, "weather", ["world.weather.set"], "fixture.keeper"),
        await world(root, "undeclared"),
      ];
      // Two worlds run at a time, while the others prepare or drop their databases.
      const runs = await Promise.allSettled(
        packs.map((pack) =>
          runNativeWorldOwnerProcess(FILE, pack, {
            timeoutMs: 180_000,
            prepare: async (fixture) => {
              const { truthOf } = await import("./world-fixture.js");
              await truthOf(fixture)(
                `UPDATE clockgrove.world_memberships
                  SET grants = ARRAY(SELECT DISTINCT unnest(grants ||
                        ARRAY['runtime:world-observe', 'runtime:world-command'])),
                      persona_id = 'persona-caretaker',
                      privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}'`,
              );
            },
          }),
        ),
      );
      for (const run of runs) if (run.status === "rejected") throw run.reason;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  420_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "lets an actor propose only the commands its world declares",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const post = (route: string, fields: object) =>
        owner.request(route, { version: 1, ...owner.scope, ...fields }, MEMBER);
      const sessionId = decodeConversationSession(
        (await post("/v1/runtime/conversations/create", { actorId: "fixture.keeper" })).body,
      ).sessionId;
      const say = async (messageId: string, text: string, session = sessionId) => {
        const answered = await post("/v1/runtime/talk", { sessionId: session, messageId, text });
        expect(answered.status).toBe(200);
        return decodeTalkReceipt(answered.body).command;
      };

      if (path.basename(owner.packName).startsWith("lead")) {
        const chat = async (actorId: string) =>
          decodeConversationSession(
            (await post("/v1/runtime/conversations/create", { actorId })).body,
          ).sessionId;
        const guide = await chat("fixture.dependent");
        const recipient = await chat("fixture.companion");
        const choices = path.basename(owner.packName) === "lead-social";
        const propose = (
          session: typeof recipient,
          id: string,
          fields: object,
          type = "social.lead",
        ) => say(id, `fixture:use world.command ${JSON.stringify({ type, ...fields })}`, session);
        if (choices) {
          for (const type of [
            "social.invite",
            "social.follow",
            "social.wait",
            "social.refuse",
            "social.promise",
            "social.promise-keep",
            "social.promise-break",
          ]) {
            const raw = await owner.submit({
              ...advanceCommand(
                owner.world,
                `raw-${type}`,
                0n,
                BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states")),
              ),
              type,
              payload: { schemaVersion: 1 },
            });
            expect(raw.status).toBe(400);
          }
          expect(await propose(recipient, "wait", {}, "social.wait")).toMatchObject({
            status: "committed",
          });
          expect(
            await owner.sql(
              "SELECT count(*) FROM clockgrove.events WHERE event_type='social.waited'",
            ),
          ).toBe("1");
        }
        const promiseCauses: Record<string, string> = {};
        if (choices) {
          for (const text of ["hello\ud800", "hello\udc00"]) {
            expect(
              await propose(
                guide,
                `malformed-${text.charCodeAt(5)}`,
                {
                  recipientId: "fixture.companion",
                  text,
                  deadline: "8640001000",
                },
                "social.promise",
              ),
            ).toMatchObject({ status: "refused", code: "invalid_input", commandId: null });
            expect(
              JSON.parse(
                await owner.sql(
                  `SELECT s.capability_evidence->'arguments'->>'json' FROM clockgrove.run_steps s JOIN clockgrove.agent_runs r USING(tenant_id,run_id) WHERE r.input_message_id='malformed-${text.charCodeAt(5)}' AND s.kind='world_command_proposal'`,
                ),
              ),
            ).toEqual({
              type: "social.promise",
              recipientId: "fixture.companion",
              text,
              deadline: "8640001000",
            });
          }
          const promise = await propose(
            guide,
            "promise",
            { recipientId: "fixture.companion", text: "Meet at the porch", deadline: "8640001000" },
            "social.promise",
          );
          expect(promise).toMatchObject({ status: "committed" });
          expect(
            await owner.sql("SELECT next_process_due_at FROM clockgrove.partition_states"),
          ).toBe("8640001000");
          expect(
            await propose(
              recipient,
              "foreign-keep",
              { promiseId: promise!.commandId },
              "social.promise-keep",
            ),
          ).toMatchObject({ status: "refused" });
          expect(
            await propose(guide, "keep", { promiseId: promise!.commandId }, "social.promise-keep"),
          ).toMatchObject({ status: "committed" });
          const broken = await propose(
            guide,
            "broken-promise",
            { recipientId: "fixture.companion", text: "Bring water", deadline: "8640001000" },
            "social.promise",
          );
          expect(
            await propose(guide, "break", { promiseId: broken!.commandId }, "social.promise-break"),
          ).toMatchObject({ status: "committed" });
          const expiring = await propose(
            guide,
            "expiring-promise",
            { recipientId: "fixture.companion", text: "Wait by the porch", deadline: "8640001000" },
            "social.promise",
          );
          expect(expiring).toMatchObject({ status: "committed" });
          Object.assign(promiseCauses, {
            "social.promise-kept": `${promise!.commandId}:event:0`,
            "social.promise-broken": `${broken!.commandId}:event:0`,
            "social.promise-expired": `${expiring!.commandId}:event:0`,
          });
          expect(
            await propose(
              guide,
              "expiring-promise",
              {
                recipientId: "fixture.companion",
                text: "Wait by the porch",
                deadline: "8640001000",
              },
              "social.promise",
            ),
          ).toEqual(expiring);
          expect(
            await owner.sql(
              "SELECT string_agg(event_type, ',' ORDER BY partition_sequence) FROM clockgrove.events WHERE event_type LIKE 'social.promise%'",
            ),
          ).toBe(
            "social.promised,social.promise-kept,social.promised,social.promise-broken,social.promised",
          );
        }
        // Both residents naturally seek the den at this first full-day boundary.
        // The dependent is en route; the companion previously selected the same shelter.
        const day = 8726400000n;
        const initialHead = BigInt(
          await owner.sql("SELECT revision FROM clockgrove.partition_states"),
        );
        const advanced = await owner.submit(
          advanceCommand(owner.world, "choose-den", day, initialHead, {
            maxInputs: 1024,
            maxEvents: 4096,
          }),
        );
        expect(advanced.status, JSON.stringify(advanced.body)).toBe(200);
        if (choices) {
          expect(
            await owner.sql(
              "SELECT simulation_time FROM clockgrove.events WHERE event_type='social.promise-expired'",
            ),
          ).toBe("8640001000");
          expect(
            JSON.parse(
              await owner.sql(
                "SELECT json_agg(json_build_object('type', event_type, 'causationId', causation_id) ORDER BY partition_sequence)::text FROM clockgrove.events WHERE event_type IN ('social.promise-kept','social.promise-broken','social.promise-expired')",
              ),
            ),
          ).toEqual(
            ["social.promise-kept", "social.promise-broken", "social.promise-expired"].map(
              (type) => ({ type, causationId: promiseCauses[type] }),
            ),
          );
          const document = decodeStored(
            JSON.parse(
              await owner.sql(`SELECT ${storedState()}::text FROM clockgrove.partition_states`),
            ),
          );
          expect(document.state.promises).toEqual([]);
          const processDeadline = document.state.processes?.reduce<bigint | null>(
            (earliest, process) =>
              process.nextAt !== null && (earliest === null || process.nextAt < earliest)
                ? process.nextAt
                : earliest,
            null,
          );
          expect(
            await owner.sql(
              "SELECT coalesce(next_process_due_at::text, 'none') FROM clockgrove.partition_states",
            ),
          ).toBe(processDeadline?.toString() ?? "none");
        }
        const offered = await propose(
          guide,
          "招".repeat(300),
          {
            recipientId: "fixture.companion",
            destinationId: "fixture.den",
          },
          choices ? "social.invite" : "social.lead",
        );
        expect(offered, JSON.stringify(offered)).toMatchObject({ status: "committed" });
        expect(offered?.commandId).toBe(
          `actor:sha256:${createHash("sha256")
            .update(`keeper:principal-runtime:${guide}:${"招".repeat(300)}`)
            .digest("hex")}`,
        );
        await owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null);
        const visibility = await owner.sql(
          `SELECT actor_id || '|' || (payload->>'detailLevel') FROM clockgrove.cognitive_events WHERE event_type='PerceptionRecorded' AND payload->>'sourceEventId'='${offered?.commandId}:event:0'`,
        );
        const follow = { guideId: "fixture.dependent", invitationId: offered?.commandId };
        if (choices) {
          expect(
            await propose(
              recipient,
              "nul-refuse",
              { ...follow, reason: "No\u0000thanks" },
              "social.refuse",
            ),
          ).toMatchObject({ status: "refused", code: "invalid_input", commandId: null });
          expect(
            JSON.parse(
              await owner.sql(
                "SELECT s.capability_evidence->'arguments'->>'json' FROM clockgrove.run_steps s JOIN clockgrove.agent_runs r USING(tenant_id,run_id) WHERE r.input_message_id='nul-refuse' AND s.kind='world_command_proposal'",
              ),
            ),
          ).toEqual({ type: "social.refuse", ...follow, reason: "No\u0000thanks" });
          expect(
            await owner.sql(
              "SELECT count(*) FROM clockgrove.events WHERE event_type='social.refused'",
            ),
          ).toBe("0");
          const refused = await propose(
            recipient,
            "refuse",
            { ...follow, reason: "I will wait here." },
            "social.refuse",
          );
          expect(refused).toMatchObject({ status: "committed" });
          const recorded = JSON.parse(
            await owner.sql(
              `SELECT e.payload->'kernelEvent' FROM clockgrove.events e WHERE e.command_id='${refused?.commandId}' AND e.event_type='social.refused'`,
            ),
          );
          expect(decodeCanonicalNode(recorded)).toMatchObject({
            attribution: { effectiveActorId: "fixture.companion" },
            payload: {
              guideId: "fixture.dependent",
              invitationId: offered?.commandId,
              reason: "I will wait here.",
            },
          });
          expect(
            await owner.sql(
              `SELECT e.causation_id = offered.event_id FROM clockgrove.events e JOIN clockgrove.events offered ON offered.command_id='${offered?.commandId}' AND offered.event_type='social.lead-offered' WHERE e.command_id='${refused?.commandId}' AND e.event_type='social.refused'`,
            ),
          ).toBe("t");
        }
        const accepted = await propose(
          recipient,
          "follow",
          follow,
          choices ? "social.follow" : "social.lead",
        );
        if (path.basename(owner.packName) === "lead-reduced") {
          expect(visibility).toBe("fixture.companion|reduced");
          expect(accepted, JSON.stringify(accepted)).toMatchObject({ status: "refused" });
          expect(
            await owner.sql(
              "SELECT count(*) FROM clockgrove.events WHERE event_type='social.lead-followed'",
            ),
          ).toBe("0");
          return;
        }
        expect(visibility).toBe("fixture.companion|full");
        expect(accepted, JSON.stringify(accepted)).toMatchObject({ status: "committed" });
        expect(
          await owner.sql(
            `SELECT string_agg(event_type, ',' ORDER BY partition_sequence) FROM clockgrove.events WHERE command_id='${accepted?.commandId}'`,
          ),
        ).toContain("social.lead-followed,movement.started");
        expect(
          await owner.sql(`SELECT followed.causation_id = offered.event_id AND walk.causation_id = followed.event_id
          FROM clockgrove.events followed JOIN clockgrove.events offered ON offered.command_id='${offered?.commandId}' AND offered.event_type='social.lead-offered'
          JOIN clockgrove.events walk ON walk.command_id=followed.command_id AND walk.event_type='movement.started'
          WHERE followed.command_id='${accepted?.commandId}' AND followed.event_type='social.lead-followed'`),
        ).toBe("t");
        expect(
          (await propose(recipient, "follow", follow, choices ? "social.follow" : "social.lead"))
            ?.commandId,
        ).toBe(accepted?.commandId);
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.events WHERE event_type='social.lead-followed'",
          ),
        ).toBe("1");
        return;
      }
      if (path.basename(owner.packName) === "weather") {
        const rain =
          'fixture:use world.command {"type":"world.weather.set","rainIntensity":"6700"}';
        const changed = await say("rain", rain);
        expect(changed).toMatchObject({ capability: "world.command", status: "committed" });
        const commandId = changed?.commandId;
        const event = JSON.parse(
          await owner.sql(
            `SELECT payload->'kernelEvent' FROM clockgrove.events WHERE command_id='${commandId}' AND event_type='weather.changed'`,
          ),
        );
        expect(decodeCanonicalNode(event)).toMatchObject({
          attribution: { effectiveActorId: "fixture.keeper" },
          payload: { rainIntensity: 6700 },
        });
        const why = await post("/v1/runtime/why", { commandId });
        expect(why.status, JSON.stringify(why.body)).toBe(200);
        expect(decodeRecordedWhy(why.body)).toMatchObject({
          commandId,
          receiptStatus: "committed",
        });

        const companion = decodeConversationSession(
          (await post("/v1/runtime/conversations/create", { actorId: "fixture.companion" })).body,
        );
        const refused = { status: "refused", code: "not_granted", commandId: null };
        const receipts = await owner.sql("SELECT count(*) FROM clockgrove.command_receipts");
        expect(await say("transfer", TRANSFER)).toMatchObject(refused);
        expect(await say("other-rain", rain, companion.sessionId)).toMatchObject(refused);
        expect(await owner.sql("SELECT count(*) FROM clockgrove.command_receipts")).toBe(receipts);
        return;
      }
      if (path.basename(owner.packName) === "transfer") {
        // The world declares resource.transfer: Keeper's transfer is admitted and the world commits it.
        const moved = await say("m1", TRANSFER);
        expect(moved).toMatchObject({ capability: "world.command", status: "committed" });
        expect(
          await owner.sql(
            `SELECT status || ' ' || (SELECT count(*) FROM clockgrove.events e WHERE e.command_id = r.command_id AND e.event_type = 'resource.transferred')
               FROM clockgrove.command_receipts r WHERE command_id = '${moved?.commandId}'`,
          ),
        ).toBe("committed 1");
        const stock = await owner.submit({
          ...advanceCommand(
            owner.world,
            "stock-demo",
            0n,
            BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states")),
          ),
          type: "resource.transfer",
          payload: {
            schemaVersion: 1,
            fromObjectId: "fixture.household-food",
            toObjectId: "fixture.trash-can",
            kind: "food",
            quantity: 3,
          },
        });
        expect(stock.status).toBe(200);
        const show =
          'fixture:use world.command {"type":"social.demonstrate","recipientId":"fixture.companion","objectId":"fixture.trash-can","kind":"food"}';
        const shown = [];
        for (const id of ["demo1", "demo2"]) {
          const demo = await say(id, show);
          expect(demo, JSON.stringify(demo)).toMatchObject({ status: "committed" });
          shown.push(demo?.commandId);
        }
        await owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null);
        const rows =
          await owner.sql(`SELECT concat_ws('|', b.payload->>'revision', b.event_id, b.payload_hash,
                 ((b.payload->>'previousRevisionId') IS NOT DISTINCT FROM lag(b.event_id) OVER (ORDER BY b.actor_sequence))::text)
          FROM clockgrove.events demo JOIN clockgrove.events meal
            ON meal.event_id = demo.causation_id AND meal.command_id = demo.command_id
          JOIN clockgrove.cognitive_events ep ON ep.payload->>'sourceEventId' = demo.event_id
          JOIN clockgrove.cognitive_events b ON b.payload->>'episodeId' = ep.payload->>'episodeId'
          WHERE demo.command_id IN ('${shown.join("','")}') AND demo.event_type = 'social.demonstrated'
            AND meal.event_type = 'resource.consumed' AND meal.partition_sequence < demo.partition_sequence
            AND ep.event_type = 'EpisodeRecorded' AND ep.actor_id = 'fixture.companion'
            AND b.actor_id = ep.actor_id AND b.event_type = 'BeliefRevised' ORDER BY (b.payload->>'revision')::integer`);
        const evidence = rows.split("\n").map((row) => row.split("|"));
        expect(evidence.map(([revision, , , linked]) => [revision, linked])).toEqual([
          ["1", "true"],
          ["2", "true"],
        ]);
        const rebuilt = await replayWitness(owner, "fixture.companion");
        for (const [, eventId, payloadHash] of evidence)
          expect(rebuilt.drafts.find((draft) => draft.eventId === eventId)).toMatchObject({
            type: "BeliefRevised",
            payloadHash,
          });
        // A command the declaration doesn't name is still refused before the world.
        expect(await say("m2", "fixture:call world.command resource.consume")).toMatchObject({
          status: "refused",
          code: "command_type_not_granted",
          commandId: null,
        });
        return;
      }
      // With no declaration, Keeper may propose nothing, not even the offer it proposed before.
      const receipts = await owner.sql("SELECT count(*) FROM clockgrove.command_receipts");
      const refused = { status: "refused", code: "not_granted", commandId: null };
      expect(await say("m1", "fixture:offer fixture.water-bowl water")).toMatchObject(refused);
      expect(await say("m2", TRANSFER)).toMatchObject(refused);
      expect(await owner.sql("SELECT count(*) FROM clockgrove.command_receipts")).toBe(receipts);
    });
  },
  240_000,
);
