// test-tier: 1
// test-seconds: 10
// test-reason: Uses the PostgreSQL command journal and undo stores.
// test-claim: Undo restores delivery balances and goods, and replay agrees after a sleeping world settles each pack's debts.
import { verifyPartitionReplay } from "@clockgrove/application";
import { decodeCanonicalNode, decodeOpaqueId } from "@clockgrove/contracts";
import { PostgreSqlArtifactStore, PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { editVisitorPolicy } from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { comeInAmounts, putResource, visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

const resident = { kind: "character", objectId: "beacon.master" };
const payment = "beacon.hammer";
const goods = "beacon.axe-01";
const deadline = 900_000;
const packs = [
  {
    name: "caravan",
    lender: "Water trader",
    now: "Waterskin",
    later: "Salt sack",
    stacks: { hammer: ["water", 4], "axe-01": ["salt", 5] },
    promised: { kind: "salt", quantity: 3 },
  },
  {
    name: "starship",
    lender: "Engineer",
    now: "Pump",
    later: "Spare fuses",
    stacks: { "axe-01": ["fuse", 4] },
    promised: { kind: "fuse", quantity: 2 },
  },
  {
    name: "guild",
    lender: "Archivist",
    now: "Atlas",
    later: "Index",
    stacks: {},
    promised: { objectId: payment },
  },
] as const;

it.each(packs)(
  "restores and settles the $name exchange",
  async (pack) => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const terms = { promised: pack.promised, inReturn: { objectId: payment } };
      const { submit, sql, authorization, target, route, identity } = await visitorFixture(
        fixture,
        "sound",
        undefined,
        true,
        async (source) => {
          await comeInAmounts(source, pack.stacks);
          const path = "policies/behavior.json";
          const behavior = decodeResource(source.resources[path]!, path) as {
            policy: { trading: object };
          };
          behavior.policy.trading = {
            schemaVersion: 1,
            deliveryRules: [
              {
                actorId: resident.objectId,
                role: "creditor",
                ...terms,
                minTrust: 0,
                maxTermMs: deadline,
              },
            ],
          };
          await putResource(source, "policies", path, behavior);
          await editVisitorPolicy(source, (policy) => ({
            ...policy,
            entities: policy.entities.map((item) => {
              const name =
                item.id === resident.objectId
                  ? pack.lender
                  : item.id === payment
                    ? pack.now
                    : item.id === goods
                      ? pack.later
                      : undefined;
              return name ? { ...item, name, description: name } : item;
            }),
          }));
        },
      );
      await sql(`INSERT INTO clockgrove_birth.kept_worlds (tenant_id,world_id,person_id,guest)
      VALUES ('${target.tenantId}','${target.worldId}','reader',false)`);
      const scope = { ...target, ...route };
      const state = () =>
        withClient(
          fixture.environment,
          async (client) =>
            (await new PostgreSqlWorldOwnerReader(client).hydrate(authorization, scope)).document
              .state,
        );
      const replay = () =>
        withClient(fixture.environment, async (client) => {
          const verifier = {
            ...authorization,
            principalId: decodeOpaqueId(`system:world:${target.worldId}`, "PrincipalId"),
          };
          const result = await verifyPartitionReplay(
            verifier,
            scope,
            "exact",
            perceptionReplayPorts(client, new PostgreSqlArtifactStore(client), verifier),
          );
          expect(result.mismatches).toEqual([]);
        });
      const act = async (id: string, action: object, commons = false) => {
        const result = await submit(
          id,
          commons ? { action } : action,
          (await state()).revision,
          identity,
          commons ? "visitor.commons" : undefined,
        );
        expect(result.outcome).toBe("committed");
        expect(result.value).not.toHaveProperty("refusal");
      };
      await submit("join");
      await act("stock", { kind: "pickup", objectId: payment });
      await act("supply", { kind: "give", objectId: payment, recipient: resident });
      if (pack.name !== "guild") await act("load", { kind: "pickup", objectId: goods });
      await act(
        "exchange",
        {
          kind: "delivery-offer",
          role: "debtor",
          other: resident,
          ...terms,
          deadline: String(deadline),
        },
        true,
      );
      const player = { kind: "persona", personaId: identity.personaId };
      const agreed = await state();
      expect(agreed.entities.find((e) => e.objectId === payment)?.heldBy).toEqual(player);
      expect(agreed.deliveries).toMatchObject([
        {
          debtor: player,
          creditor: resident,
          give: pack.promised,
          deadline: BigInt(deadline),
          acceptedAt: pack.name === "caravan" ? 100_000n : expect.any(BigInt),
        },
      ]);
      const give = (id: string) =>
        pack.name === "guild"
          ? act(id, { kind: "give", objectId: payment, recipient: resident })
          : act(
              id,
              {
                kind: "amount-give",
                objectId: goods,
                quantity: pack.name === "caravan" ? 1 : 2,
                to: resident.objectId,
              },
              true,
            );
      await give("give");
      const after = await state();
      if (pack.name === "caravan") expect(after.deliveries).toMatchObject([{ remaining: 2 }]);
      else expect(after.deliveries ?? []).toEqual([]);
      const undo = await submit(
        "undo",
        { action: { kind: "undo" } },
        null,
        identity,
        "visitor.commons",
      );
      expect(undo.value).toMatchObject({ undone: { acts: 1 } });
      const restored = await state();
      expect(restored.deliveries).toEqual(agreed.deliveries);
      expect(restored.entities).toEqual(agreed.entities);
      await replay();
      await give("repeat");
      const slept = await submit(
        "sleep",
        { targetTime: 43_200_000n, maxInputs: 1024, maxEvents: 4096 },
        null,
        identity,
        "world.advance",
      );
      expect(slept.outcome).toBe("committed");
      const awake = await state();
      expect(
        await sql(
          `SELECT string_agg(DISTINCT payload->'proposition'->>'relation', ','
             ORDER BY payload->'proposition'->>'relation')
           FROM clockgrove.cognitive_events
           WHERE actor_id='beacon.master' AND event_type='BeliefRevised'
             AND payload->'proposition'->>'relation' IN ('promised','kept','defaulted')`,
        ),
      ).toBe(pack.name === "caravan" ? "defaulted,promised" : "kept,promised");
      expect(awake.simulationTime).toBe(43_200_000n);
      expect(awake.deliveries ?? []).toEqual([]);
      const due: unknown[] = JSON.parse(
        await sql(`SELECT coalesce(json_agg(payload->'kernelEvent' ORDER BY partition_sequence),'[]')
      FROM clockgrove.events WHERE event_type='delivery.due'`),
      );
      expect(due.map((node) => decodeCanonicalNode(node))).toMatchObject(
        pack.name === "caravan"
          ? [
              { simulationTime: 700_000n, payload: { deliveryId: "exchange", outcome: "warning" } },
              { simulationTime: 900_000n, payload: { deliveryId: "exchange", outcome: "broken" } },
            ]
          : [],
      );
      if (pack.name === "guild") {
        expect(awake.entities.find((e) => e.objectId === payment)?.heldBy).toEqual(resident);
      } else {
        expect(awake.entities.find((e) => e.objectId === goods)?.resource?.quantity).toBe(
          pack.name === "caravan" ? 4 : 2,
        );
        expect(awake.entities).toContainEqual(
          expect.objectContaining({
            heldBy: resident,
            resource: expect.objectContaining({
              kind: pack.promised.kind,
              quantity: pack.name === "caravan" ? 1 : 2,
            }),
          }),
        );
      }
      await replay();
    });
  },
  60_000,
);
