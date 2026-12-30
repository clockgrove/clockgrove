// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 25.5
// test-claim: Each timeline reads its pinned documents, governed summary citations and policy
//   adoptions in sessions and inspectors; current source and branch audience grants govern shared
//   reads
import {
  type ConsolidationPorts,
  openConsolidation,
  runConsolidation,
} from "@clockgrove/application";
import {
  type ContextInspection,
  type DocumentVersionView,
  decodeBrowserScope,
  decodeConversationSession,
  decodeOpaqueId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import { DEFAULT_CONSOLIDATION_POLICY } from "@clockgrove/kernel";
import { PostgreSqlActorDocuments, PostgreSqlPolicyBindings } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import type { PolicyBindingsView } from "../src/policy-bindings.js";
import { adoptStayPolicy, grantPolicyAccess } from "./policy-wake-fixture.js";
import { advanceCommand, fixtureConsolidation } from "./world-fixture.js";
import { forkAsFixtureMember, prepareFixtureCognition } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/branch-documents-policies.journey.postgres.test.ts";
const actorId = "fixture.keeper";
const path = "skills/policy/SKILL.md";
it("reads fork-pinned documents, shared summaries and policy adoptions in each timeline", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", { prepare: grantPolicyAccess });
    return;
  }
  await withNativeWorldOwner(
    async (owner) => {
      const { timelineId: live, tenantId } = decodeBrowserScope(owner.scope);
      const principalId = decodeOpaqueId("principal-runtime", "PrincipalId");
      const authority = (category: "public_scene" | "private_cognition") => ({
        tenantId,
        principalId,
        privacyCeiling: { version: 1 as const, allowedCategories: [category] },
      });
      const post = (timelineId: string, route: string, fields: object) =>
        owner.request(route, { ...owner.scope, timelineId, ...fields });
      const inspectTurn = (timeline: string, sessionId: string, turn: number) =>
        post(timeline, "/v1/runtime/context/inspect", { version: 1, sessionId, turn });
      const citedEvent = (timeline: string, command: string) =>
        owner.sql(`SELECT event_id FROM clockgrove.events WHERE timeline_id='${timeline}' AND command_id='${command}'
          AND privacy_class='public_scene' ORDER BY simulation_time DESC,event_id LIMIT 1`);

      await owner.sql(
        `UPDATE clockgrove.world_memberships SET grants=grants || ARRAY['runtime:world-author'] WHERE timeline_id='${live}'`,
      );
      const inherited = await adoptStayPolicy(owner, actorId);
      const summary = async (
        timelineId: string,
        simulationTime: number,
        text: string,
        citation?: string,
      ) =>
        owner.withSqlClient(async (client) => {
          const scope = {
            ...owner.scope,
            timelineId,
            actorId: null,
            audience: { kind: "space" as const, id: owner.scope.spaceId },
          };
          const ports: ConsolidationPorts = {
            ...fixtureConsolidation(client),
            summarize: async ({ sources }) => {
              const eventId = citation ?? [...sources.keys()][0];
              if (!eventId || !sources.has(eventId)) throw new Error("missing public source");
              return { sentences: [{ text, cites: [eventId] }] };
            },
          };
          const opened = await openConsolidation(ports, { scope, simulationTime });
          if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
          const result = await runConsolidation(ports, scope, opened.job.consolidationId);
          expect(result.state, JSON.stringify(result)).toBe("committed");
        });
      const readShared = (timelineId: string) =>
        owner.withSqlClient((client) =>
          new PostgreSqlActorDocuments(client).scopedSummaries(authority("public_scene"), {
            ...owner.scope,
            timelineId,
          }),
        );
      const now = Number(inherited.now);
      await summary(live, now, "The world has a public record at the cut.");
      const [initial] = await readShared(live);
      expect(initial?.content).toContain("at the cut");
      // Each of the two inspected branch turns records its own model-backed context.
      const fork = await forkAsFixtureMember(owner, "document-reads", { modelCallLimit: 2 });
      const branch = fork.branchTimelineId;
      await owner.sql(`INSERT INTO clockgrove.world_memberships
      SELECT (jsonb_populate_record(m,jsonb_build_object('timeline_id','${branch}'))).*
      FROM clockgrove.world_memberships m WHERE timeline_id='${live}'`);
      const call = (timelineId: string, route: string, fields: object) =>
        post(timelineId, route, { actorId, ...fields });
      const checked = (response: Awaited<ReturnType<typeof post>>) => {
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        return response.body;
      };
      const openSession = async (timeline: string) =>
        decodeConversationSession(
          checked(await call(timeline, "/v1/runtime/conversations/create", { version: 1 })),
        ).sessionId;
      const read = async (timelineId: string, documentVersion?: number, documentPath = path) => {
        const response = await call(timelineId, "/v1/runtime/actor-documents/read", {
          version: 1,
          path: documentPath,
          documentVersion,
        });
        return { status: response.status, body: response.body as DocumentVersionView };
      };
      const policies = async (timelineId: string) => {
        const response = await call(timelineId, "/v1/runtime/policy-bindings", {
          schemaVersion: 1,
        });
        return (checked(response) as PolicyBindingsView).bindings;
      };
      expect((await read(live)).body).toMatchObject({
        documentId: inherited.documentId,
        version: 1,
      });
      expect(await policies(live)).toMatchObject([{ bindingId: "wake-binding", status: "active" }]);
      const retired = await call(live, "/v1/runtime/policy-binding-retire", {
        schemaVersion: 1,
        bindingId: "wake-binding",
      });
      checked(retired);
      await inherited.patch(inherited.novel, 1);
      await inherited.adopt("live-later", 2);
      expect((await read(live)).body).toMatchObject({ version: 2, content: inherited.novel });
      expect((await policies(live)).map(({ bindingId }) => bindingId)).toEqual([
        "wake-binding",
        "live-later",
      ]);
      await prepareFixtureCognition(owner, "live-new-summary-source");
      await summary(
        live,
        now + DEFAULT_CONSOLIDATION_POLICY.cadenceMs,
        "The keeper ate after the cut.",
        await citedEvent(live, "live-new-summary-source"),
      );
      expect((await readShared(live))[0]?.content).toContain("after the cut");
      expect(await readShared(branch)).toEqual([initial]);
      const atCut = await read(branch);
      expect(atCut.status, JSON.stringify(atCut.body)).toBe(200);
      expect(atCut.body).toMatchObject({
        documentId: inherited.documentId,
        version: 1,
        content: inherited.content,
      });
      expect((await read(branch, 2)).status).toBe(404);
      expect(await policies(branch)).toMatchObject([
        {
          bindingId: "wake-binding",
          status: "active",
          source: { documentId: inherited.documentId, version: 1 },
        },
      ]);
      const firstAdvance = advanceCommand(
        owner.world,
        "branch-before-session",
        BigInt(now) + 1n,
        null,
      );
      checked(
        await owner.submit(
          { ...firstAdvance, target: { ...firstAdvance.target, timelineId: branch } },
          { timelineId: branch },
        ),
      );
      expect(await policies(branch)).toMatchObject([
        { bindingId: "wake-binding", status: "active" },
      ]);
      const branchSessionId = await openSession(branch);
      const branchPath = "skills/branch-policy/SKILL.md";
      const branchScope = { ...decodeBrowserScope(owner.scope), timelineId: branch };
      const branchActor = decodeOpaqueId(actorId, "ObjectId");
      await owner.withSqlClient(async (client) => {
        const created = await new PostgreSqlActorDocuments(client).change(
          authority("private_cognition"),
          {
            ...branchScope,
            actorId,
            principalId,
            personaId: "persona-runtime",
            proposer: { kind: "operator" },
            changeSetId: "branch-local-policy",
            operations: [{ op: "create", path: branchPath, content: inherited.novel }],
          },
        );
        if (created.status !== "committed") throw new Error(JSON.stringify(created));
        const adopted = await new PostgreSqlPolicyBindings(client).adopt({
          scope: { ...branchScope, actorId: branchActor },
          bindingId: "branch-local-binding",
          sourceDocumentId: created.documents[0]!.documentId,
          sourceVersion: 1,
          adoptedAt: inherited.now as SimTimeMs,
          grantedCapabilities: ["perception.list"],
        });
        expect(adopted.status).toBe("adopted");
      });
      expect((await read(branch, undefined, branchPath)).body).toMatchObject({
        path: branchPath,
        content: inherited.novel,
      });
      expect((await read(live, undefined, branchPath)).status).toBe(404);
      const recordedDocuments = (result: Awaited<ReturnType<typeof post>>) => {
        const evidence = checked(result) as ContextInspection;
        expect(evidence.reassembledHash).toBe(evidence.manifest.manifestHash);
        return evidence.manifest.entries.filter((item) => item.source === "document");
      };
      const documentEntries = async (timelineId: string, turnNumber = 1) => {
        const sessionId = timelineId === branch ? branchSessionId : await openSession(timelineId);
        const turn = await post(timelineId, "/v1/runtime/talk", {
          version: 1,
          sessionId,
          messageId: `policy-context-${turnNumber}`,
          text: "What policy do you follow?",
        });
        checked(turn);
        const inspected = await inspectTurn(timelineId, sessionId, turnNumber);
        return recordedDocuments(inspected);
      };
      const branchEntries = await documentEntries(branch);
      const liveEntries = await documentEntries(live);
      const includedSummary = (sourceId: string, version: number) =>
        expect.objectContaining({ sourceId, version, scope: "space", decision: "included" });
      for (const [entries, version] of [
        [branchEntries, 1],
        [liveEntries, 2],
      ] as const) {
        expect(entries).toContainEqual(includedSummary(initial!.documentId, version));
        expect(entries).toContainEqual(
          expect.objectContaining({ label: path, version, sourceId: inherited.documentId }),
        );
      }
      expect(branchEntries).toContainEqual(
        expect.objectContaining({ label: branchPath, version: 1 }),
      );
      expect(liveEntries.some((item) => item.label === branchPath)).toBe(false);

      for (const timeline of [branch, live]) {
        const member = `WHERE timeline_id='${timeline}' AND principal_id='principal-runtime'`;
        await owner.sql(
          `UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-observe') ${member}`,
        );
        expect(await readShared(branch)).toEqual([]);
        if (timeline === live)
          expect((await inspectTurn(branch, branchSessionId, 1)).status).toBe(404);
        await owner.sql(
          `UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe') ${member}`,
        );
      }
      const expiration = BigInt(
        await owner.sql(
          `SELECT expires_at FROM clockgrove.actor_policy_bindings WHERE binding_id='wake-binding'`,
        ),
      );
      const branchAction = advanceCommand(owner.world, "branch-public-scene", expiration, null, {
        maxInputs: 1024,
        maxEvents: 1024,
      });
      const advanced = await owner.submit(
        { ...branchAction, target: { ...branchAction.target, timelineId: branch } },
        { timelineId: branch },
      );
      checked(advanced);
      const branchEvent = await citedEvent(branch, "branch-public-scene");
      await summary(
        branch,
        Number(expiration),
        "The branch recorded a public change.",
        branchEvent,
      );
      const [branchSummary] = await readShared(branch);
      expect(branchSummary?.content).toContain(branchEvent);
      expect(branchSummary?.documentId).not.toBe(initial!.documentId);
      expect(await documentEntries(branch, 2)).toContainEqual(
        includedSummary(branchSummary!.documentId, 1),
      );
      expect(recordedDocuments(await inspectTurn(branch, branchSessionId, 1))).toEqual(
        branchEntries,
      );
      expect((await readShared(live)).map(({ documentId }) => documentId)).toEqual([
        initial!.documentId,
      ]);
      expect(
        (await documentEntries(live)).some((e) => e.sourceId === branchSummary!.documentId),
      ).toBe(false);
      expect(
        (await policies(branch)).map(({ bindingId, status }) => [bindingId, status]).sort(),
      ).toEqual([
        ["branch-local-binding", "expired"],
        ["wake-binding", "expired"],
      ]);
      expect((await policies(live)).map(({ bindingId, status }) => [bindingId, status])).toEqual([
        ["wake-binding", "retired"],
        ["live-later", "active"],
      ]);
    },
    { ruleExecution: "on" },
  );
}, 240_000);
