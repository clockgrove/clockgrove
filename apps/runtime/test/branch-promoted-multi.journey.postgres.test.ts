// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: Four ordered pond commands commit atomically, recover connection interruption and
//   retain complete fresh live receipts without private branch history.
import { canonicalBytes } from "@clockgrove/application";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { advanceCommand, connect, withClient } from "./world-fixture.js";
import { authoringBranches } from "./world-owner/authoring.js";
import { expectAppliedCommands, promotionJourney } from "./world-owner/physical-promotion.js";
import { confirmPromotion, promotionCase, promotionCreator } from "./world-owner/promotion-case.js";

it(
  "atomically promotes ordered pond intent and recovers connection loss without copying private history",
  promotionJourney(
    "fixture/reference+pond-stock",
    "multi-promotion",
    async ({ owner, db, initial, live, state, rows }) => {
      const { author, scope, common, catalog } = initial;
      let original = await state(live);
      const intent = {
        ...common,
        changesetId: "pond-promotion",
        intentSummary: "Create a funded pond with its installed asset",
        requiredGrants: ["entities", "spaces", "resources", "assets"].map((name) => ({
          grant: `world.author.${name}`,
        })),
        operations: [
          {
            opId: "water",
            action: "seed",
            kind: "resource",
            entityId: { symbol: "pond" },
            quantity: 500n,
          },
          {
            opId: "still",
            action: "create",
            target: "asset-binding",
            id: "binding.pond",
            symbol: null,
            subjectId: { symbol: "pond" },
            assetId: "asset.pond-still",
          },
          {
            opId: "pond",
            action: "create",
            target: "entity",
            id: "pond-1",
            symbol: "pond",
            archetypeId: "fixture.water-source-kind@1",
            spaceId: { symbol: "area" },
            locationId: null,
          },
          {
            opId: "area",
            action: "create",
            target: "space",
            id: "pond-area",
            symbol: "area",
            region: {
              regionId: "pond-area",
              version: 1,
              frameId: "frame-grove",
              frameVersion: 1,
              shape: { kind: "circle", center: [50n, 50n], radius: 10n },
            },
          },
        ],
      };
      const attempt = (client: PostgreSqlClient = db) =>
        promotionCase(
          client,
          authoringBranches(client),
          promotionCreator(author),
          scope,
          intent,
          catalog,
          "promote-pond",
        );
      const promotion = attempt();
      expectAppliedCommands(
        await promotion.apply(author),
        "world.space.create",
        "world.entity.create",
        "world.asset-binding.create",
        "world.resource.seed",
      );
      const preview = await state(scope.timelineId);
      const display = await promotion.review();
      if (!("operationsHash" in display)) throw new Error(display.status);
      expect(display.status).toBe("needs_confirmation");
      expect(display.commands.map((c) => c.type)).toEqual([
        "world.space.create",
        "world.entity.create",
        "world.asset-binding.create",
        "world.resource.seed",
      ]);
      await owner.withSqlClient((client) =>
        client.query(
          `INSERT INTO clockgrove.events OVERRIDING USER VALUE
      SELECT (jsonb_populate_record(NULL::clockgrove.events, to_jsonb(e) ||
        jsonb_build_object('event_id','multi-private-'||kind,'event_type',kind,
          'stream_sequence',e.stream_sequence+n,'partition_sequence',e.partition_sequence+n,
          'payload',jsonb_build_object('privatePreviewHistory',kind),'payload_hash','multi-private-'||kind,
          'event_bytes',convert_to('multi-private-'||kind,'UTF8')))).*
      FROM (SELECT * FROM clockgrove.events WHERE tenant_id=$1 AND timeline_id=$2 ORDER BY partition_sequence DESC LIMIT 1) e
      CROSS JOIN (VALUES ('memory.recorded',1),('conversation.message',2),('tool.result',3),('delivery.approved',4)) private(kind,n)`,
          [scope.tenantId, scope.timelineId],
        ),
      );
      const history = (timeline: string) =>
        rows(
          "SELECT event_id,command_id,event_type,event_bytes,payload_hash,payload FROM clockgrove.events WHERE tenant_id=$1 AND timeline_id=$2 ORDER BY journal_position",
          [scope.tenantId, timeline],
        );
      const branchHistory = await history(scope.timelineId);
      expect(
        branchHistory.filter((e) => String(e.event_id).startsWith("multi-private-")),
      ).toHaveLength(4);
      expect(await promotion.confirm(display.originalHash)).toMatchObject({
        status: "needs_confirmation",
      });
      expect(await state(live)).toEqual(original);
      const changed = await owner.submit({
        ...advanceCommand(owner.world, "multi-live-weather", 0n, null),
        type: "world.weather.set",
        payload: { schemaVersion: 2, rainIntensity: 7000 },
      });
      expect(changed.status).toBe(200);
      original = await state(live);
      expect(await promotion.confirm(display.operationsHash)).toMatchObject({
        status: "needs_confirmation",
      });
      expect(await state(live)).toEqual(original);
      const plan = await promotion.review();
      if (!("operationsHash" in plan)) throw new Error(plan.status);
      const before = await history(live);
      const dispatches = () =>
        rows(
          "SELECT dispatch_id,event_id FROM clockgrove.event_dispatches WHERE tenant_id=$1 AND timeline_id=$2 ORDER BY dispatch_id",
          [scope.tenantId, live],
        );
      const previousDispatches = await dispatches();
      const previewDeliveries = () =>
        rows(
          "SELECT to_jsonb(d) delivery FROM clockgrove.deliveries d WHERE tenant_id=$1 AND timeline_id=$2 ORDER BY dedupe_key",
          [scope.tenantId, scope.timelineId],
        );
      const privateDeliveries = await previewDeliveries();
      for (const phase of ["prefix", "before", "during", "after"] as const) {
        const connection = connect(owner.fixture.environment);
        try {
          const backend = await connection.query("SELECT pg_backend_pid() AS pid");
          const { pid } = backend.rows[0] as { pid: number };
          let begun = 0;
          let appended = 0;
          let interrupted = false;
          const client: PostgreSqlClient = {
            query: async (sql, values) => {
              if (sql.includes("clockgrove.begin_command(")) begun++;
              if (sql.includes("clockgrove.append_command(")) appended++;
              const boundary =
                phase === "prefix"
                  ? appended === 1 && sql.includes("clockgrove.append_command(")
                  : phase === "before"
                    ? begun === 1 && sql.includes("clockgrove.begin_command(")
                    : phase === "during"
                      ? appended === 2 && sql.includes("clockgrove.append_command(")
                      : begun > 0 && sql === "COMMIT";
              const result =
                boundary && phase === "before" ? { rows: [] } : await connection.query(sql, values);
              if (boundary && !interrupted) {
                interrupted = true;
                if (phase === "prefix") {
                  await expect(
                    connection.query(
                      "SET CONSTRAINTS clockgrove.complete_transfer_promotion IMMEDIATE",
                    ),
                  ).rejects.toMatchObject({ code: "42501" });
                  throw new Error("incomplete promotion refused by deferred constraint");
                }
                await owner.withSqlClient((admin) =>
                  admin.query("SELECT pg_terminate_backend($1)", [pid]),
                );
                throw new Error(`interrupted ${phase} promotion`);
              }
              return result;
            },
          };
          await expect(attempt(client).confirm(plan.operationsHash)).rejects.toThrow();
          expect(interrupted).toBe(true);
        } finally {
          await connection.close().catch(() => undefined);
        }
        if (phase !== "after") expect(await state(live)).toEqual(original);
        if (phase !== "after") expect(await history(live)).toEqual(before);
      }
      const saved = await withClient(owner.fixture.environment, (client) =>
        attempt(client).confirm(plan.operationsHash),
      );
      if (!("receipts" in saved)) throw new Error(saved.status);
      expect(saved.receipts.map((r) => r.commandId)).toEqual(plan.commands.map((c) => c.commandId));
      expect(saved.receipts.every((r) => r.status === "committed")).toBe(true);
      expect(saved.canonicalEventIds).toHaveLength(4);
      expect(saved.receipts.map((r) => r.canonicalEventIds.length)).toEqual([1, 1, 1, 1]);
      const retained = await rows(
        `SELECT p.branch_timeline_id,p.command_ids,
        d.inputs#>>'{promotion,originalHash}' original,d.inputs#>>'{promotion,rebasedHash}' rebased,
        d.inputs#>>'{promotion,confirmationDocument}' conflicts,d.inputs#>>'{promotion,answersDocument}' answers
        FROM clockgrove.promotions p JOIN clockgrove.authority_decisions d USING(tenant_id,authority_decision_id,command_id)
        WHERE p.tenant_id=$1 AND p.promotion_id=$2`,
        [scope.tenantId, "promote-pond"],
      );
      expect(retained).toEqual([
        {
          branch_timeline_id: scope.timelineId,
          command_ids: saved.receipts.map((r) => r.commandId),
          original: plan.originalHash,
          rebased: plan.changesetHash,
          conflicts: plan.confirmationDocument,
          answers: new TextDecoder().decode(
            canonicalBytes({ answers: [], confirmation: confirmPromotion(plan.operationsHash) }),
          ),
        },
      ]);
      const decisions = await rows(
        `SELECT command_id,authority_decision_id FROM clockgrove.authority_decisions
        WHERE tenant_id=$1 AND command_id=ANY($2::text[]) ORDER BY command_id`,
        [scope.tenantId, saved.receipts.map((r) => r.commandId)],
      );
      expect(decisions).toEqual(
        saved.receipts
          .map((r) => ({ command_id: r.commandId, authority_decision_id: r.authorityDecisionId }))
          .sort((a, b) => a.command_id.localeCompare(b.command_id)),
      );
      expect(
        saved.receipts.every((r) => !branchHistory.some((e) => e.command_id === r.commandId)),
      ).toBe(true);

      const after = await history(live);
      expect(after.slice(0, before.length)).toEqual(before);
      const suffix = after.slice(before.length);
      expect(suffix.map((e) => e.event_id)).toEqual(saved.canonicalEventIds);
      expect(suffix.map((e) => e.command_id)).toEqual(
        saved.receipts.flatMap((r) => r.canonicalEventIds.map(() => r.commandId)),
      );
      for (const event of suffix)
        for (const privateEvent of branchHistory) {
          expect(event.event_id).not.toEqual(privateEvent.event_id);
          expect(event.event_bytes).not.toEqual(privateEvent.event_bytes);
          expect(event.payload_hash).not.toEqual(privateEvent.payload_hash);
        }
      const newDispatches = (await dispatches()).filter(
        (d) => !previousDispatches.some((p) => p.dispatch_id === d.dispatch_id),
      );
      expect(newDispatches.length).toBeGreaterThan(0);
      expect(
        newDispatches.every((d) => saved.canonicalEventIds.some((id) => id === d.event_id)),
      ).toBe(true);
      expect(await previewDeliveries()).toEqual(privateDeliveries);
      expect(await history(scope.timelineId)).toEqual(branchHistory);
      expect(await state(scope.timelineId)).toEqual(preview);
      expect((await state(live)).entities.find((e) => e.objectId === "pond-1")).toMatchObject({
        spaceId: "pond-area",
        resource: { kind: "water", quantity: 500 },
      });
      expect(
        (await state(live)).entities.find((e) => e.objectId === "fixture.household-water")?.resource
          ?.quantity,
      ).toBe(
        original.entities.find((e) => e.objectId === "fixture.household-water")!.resource!
          .quantity - 500,
      );
      expect(await promotion.confirm(plan.operationsHash)).toEqual(saved);
      expect(await history(live)).toEqual(after);
    },
  ),
  180_000,
);
