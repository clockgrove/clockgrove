// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 9.6
// test-claim: A branch creator edits only installed structural links, and an ordinary physical read
//   requires both endpoints in its projection
import { decodeCanonicalNode } from "@clockgrove/application";
import { reduceWorldEvent, type WorldEvent } from "@clockgrove/domain";
import { expect, it } from "vitest";
import { applyBranchChangeset } from "../src/branch-changesets.js";
import { withClient } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  authoringPhysicalState,
} from "./world-owner/authoring.js";
import { fixtureForkAuthor } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/branch-authored-relationships.journey.postgres.test.ts";
it("edits signed structural relationships and reads only links with two projected endpoints", async () => {
  if (!isNativeWorldOwnerChild())
    return runNativeWorldOwnerProcess(file, "fixture/reference+structural");
  await withNativeWorldOwner(
    async (owner) => {
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe') WHERE principal_id='principal-runtime'",
      );
      const { common, catalog, scope, cut } = await authoringFixture(owner, "structural-author");
      const read = (timelineId: string, credential?: string) =>
        owner.request(
          "/v1/runtime/structural-relationships",
          { version: 1, ...scope, timelineId },
          credential,
        );
      const live = cut.manifest.parentTimelineId;
      const original = await authoringPhysicalState(owner, scope, live);
      const keeper = "fixture.keeper",
        dependent = "fixture.dependent";
      const initial = {
        id: "fixture.garden-keeper",
        kind: "fixture.tends",
        fromId: keeper,
        toId: "fixture.herb",
      };
      expect(original.structuralRelationships?.map((r) => r.id)).toEqual([
        initial.id,
        "fixture.store-delivery",
      ]);
      expect(await read(live)).toMatchObject({
        status: 200,
        body: { version: 1, relationships: [initial] },
      });
      const branch = scope.timelineId;
      expect((await read(branch)).body).toEqual({ version: 1, relationships: [initial] });
      await withClient(owner.fixture.environment, async (client) => {
        const port = authoringBranches(client);
        const apply = (id: string, fields: Record<string, unknown>) =>
          applyBranchChangeset(
            client,
            port,
            fixtureForkAuthor(owner, id),
            scope,
            {
              ...common,
              changesetId: id,
              intentSummary: id,
              requiredGrants: [{ grant: "world.author.entities" }],
              operations: [{ opId: "edge", target: "relationship", ...fields }],
            },
            catalog,
          );
        expect(
          await apply("unavailable-link", {
            action: "remove",
            id: { id: "fixture.store-delivery" },
          }),
        ).toMatchObject({
          refusals: [{ code: "unknown_reference" }],
        });
        const created = {
          id: "fixture.authored-care",
          kind: "fixture.tends",
          fromId: keeper,
          toId: dependent,
        };
        const endpoints = (r: typeof created) => ({
          kind: r.kind,
          fromId: { id: r.fromId },
          toId: { id: r.toId },
        });
        const addition = { action: "create", id: created.id, symbol: null, ...endpoints(created) };
        const receipt = await apply("add-link", addition);
        expect(receipt).toMatchObject({
          status: "ready",
          commands: [{ type: "world.relationship.create", receipt: { status: "committed" } }],
        });
        expect(await apply("add-link", addition)).toEqual(receipt);
        expect((await read(branch)).body).toEqual({
          version: 1,
          relationships: [created, initial],
        });
        expect((await read(branch, "outsider-session-token")).status).toBe(403);
        const changed = { ...initial, kind: "fixture.supplies", toId: dependent };
        expect(
          await apply("edit-link", {
            action: "update",
            id: { id: initial.id },
            ...endpoints(changed),
          }),
        ).toMatchObject({ status: "ready" });
        expect((await read(branch)).body).toEqual({
          version: 1,
          relationships: [created, changed],
        });
        expect(
          await apply("remove-link", { action: "remove", id: { id: initial.id } }),
        ).toMatchObject({ status: "ready" });
        expect((await read(branch)).body).toEqual({ version: 1, relationships: [created] });
        const final = await authoringPhysicalState(owner, scope, branch);
        const events = await owner.withSqlClient(async (db) =>
          (
            await db.query(
              "SELECT payload->'kernelEvent' AS event FROM clockgrove.events WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND event_type='relationship.authored' ORDER BY partition_sequence",
              [scope.tenantId, scope.worldId, branch],
            )
          ).rows.map((row) => decodeCanonicalNode((row as { event: unknown }).event) as WorldEvent),
        );
        expect(events).toHaveLength(3);
        expect(
          events.every(
            (e) => e.attribution.principalId === fixtureForkAuthor(owner, "add-link").principalId,
          ),
        ).toBe(true);
        const replayed = events.reduce(reduceWorldEvent, {
          ...original,
          timelineId: events[0]!.timelineId,
        });
        expect(replayed.structuralRelationships).toEqual(final.structuralRelationships);
        expect(await authoringPhysicalState(owner, scope, live)).toEqual(original);
        expect((await read(live)).body).toEqual({ version: 1, relationships: [initial] });
      });
    },
    { modelRoutes: false },
  );
}, 180_000);
