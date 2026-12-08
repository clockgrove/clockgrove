import { openConsolidation, runConsolidation } from "@clockgrove/application";
import {
  type ContextInspection,
  type DocumentVersionView,
  decodeBrowserScope,
  decodeConversationSession,
  decodeOpaqueId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import { DEFAULT_BELIEF_POLICY, DEFAULT_CONSOLIDATION_POLICY } from "@clockgrove/kernel";
import {
  PostgreSqlActorDocuments,
  PostgreSqlConsolidationStore,
  PostgreSqlPolicyBindings,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
import type { PolicyBindingsView } from "../src/policy-bindings.js";
import { adoptStayPolicy, grantPolicyAccess } from "./policy-wake-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import { forkFixtureWorld, prepareFixtureCognition } from "./world-owner/fork.js";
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
      const { timelineId: live } = decodeBrowserScope(owner.scope);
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
          const ports = {
            store: new PostgreSqlConsolidationStore(client),
            policy: DEFAULT_CONSOLIDATION_POLICY,
            beliefPolicy: DEFAULT_BELIEF_POLICY,
            decider: undefined,
          };
          const opened = await openConsolidation(ports, { scope, simulationTime });
          if (opened.status !== "opened") throw new Error(JSON.stringify(opened));
          const result = await runConsolidation(
            {
              ...ports,
              summarize: async ({ sources }) => {
                const eventId = citation ?? [...sources.keys()][0];
                if (!eventId || !sources.has(eventId)) throw new Error("missing public source");
                return { sentences: [{ text, cites: [eventId] }] };
              },
            },
            scope,
            opened.job.consolidationId,
          );
          expect(result.state, JSON.stringify(result)).toBe("committed");
        });
      const readShared = (timelineId: string) =>
        owner.withSqlClient((client) =>
          new PostgreSqlActorDocuments(client).scopedSummaries(
            {
              tenantId: decodeBrowserScope(owner.scope).tenantId,
              principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
              privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
            },
            { ...owner.scope, timelineId },
          ),
        );
      const now = Number(inherited.now);
      await summary(live, now, "The world has a public record at the cut.");
      const [initial] = await readShared(live);
      expect(initial?.content).toContain("at the cut");
      const fork = await forkFixtureWorld(owner, "document-reads");
      const branch = fork.branchTimelineId;
      await owner.sql(`INSERT INTO clockgrove.world_memberships
      SELECT (jsonb_populate_record(m,jsonb_build_object('timeline_id','${branch}'))).*
      FROM clockgrove.world_memberships m WHERE timeline_id='${live}'`);
      const call = (timelineId: string, route: string, fields: object) =>
        owner.request(route, { ...owner.scope, timelineId, actorId, ...fields });
      const session = await call(branch, "/v1/runtime/conversations/create", { version: 1 });
      expect(session.status, JSON.stringify(session.body)).toBe(200);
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
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        return (response.body as PolicyBindingsView).bindings;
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
      expect(retired.status, JSON.stringify(retired.body)).toBe(200);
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
        await owner.sql(
          "SELECT event_id FROM clockgrove.events WHERE command_id='live-new-summary-source' AND privacy_class='public_scene' ORDER BY event_id LIMIT 1",
        ),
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
      const branchPath = "skills/branch-policy/SKILL.md";
      const branchScope = { ...decodeBrowserScope(owner.scope), timelineId: branch };
      const branchActor = decodeOpaqueId(actorId, "ObjectId");
      await owner.withSqlClient(async (client) => {
        const principalId = decodeOpaqueId("principal-runtime", "PrincipalId");
        const created = await new PostgreSqlActorDocuments(client).change(
          {
            tenantId: branchScope.tenantId,
            principalId,
            privacyCeiling: { version: 1, allowedCategories: ["private_cognition"] },
          },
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
      const inspectTurn = (timelineId: string, sessionId: string, turn: number) =>
        owner.request("/v1/runtime/context/inspect", {
          version: 1,
          ...owner.scope,
          timelineId,
          sessionId,
          turn,
        });
      const documentEntries = async (timelineId: string, turnNumber = 1) => {
        const created =
          timelineId === branch
            ? session
            : await call(timelineId, "/v1/runtime/conversations/create", { version: 1 });
        const sessionId = decodeConversationSession(created.body).sessionId;
        const turn = await owner.request("/v1/runtime/talk", {
          version: 1,
          ...owner.scope,
          timelineId,
          sessionId,
          messageId: "policy-context-" + turnNumber,
          text: "What policy do you follow?",
        });
        expect(turn.status, JSON.stringify(turn.body)).toBe(200);
        const inspected = await inspectTurn(timelineId, sessionId, turnNumber);
        expect(inspected.status, JSON.stringify(inspected.body)).toBe(200);
        const evidence = inspected.body as ContextInspection;
        expect(evidence.reassembledHash).toBe(evidence.manifest.manifestHash);
        return evidence.manifest.entries.filter((item) => item.source === "document");
      };
      const branchEntries = await documentEntries(branch);
      const liveEntries = await documentEntries(live);
      expect(branchEntries).toContainEqual(
        expect.objectContaining({
          sourceId: initial!.documentId,
          version: 1,
          scope: "space",
          decision: "included",
        }),
      );
      expect(liveEntries).toContainEqual(
        expect.objectContaining({
          sourceId: initial!.documentId,
          version: 2,
          scope: "space",
          decision: "included",
        }),
      );
      expect(branchEntries).toContainEqual(
        expect.objectContaining({ label: path, version: 1, sourceId: inherited.documentId }),
      );
      expect(branchEntries).toContainEqual(
        expect.objectContaining({ label: branchPath, version: 1 }),
      );
      expect(liveEntries).toContainEqual(
        expect.objectContaining({ label: path, version: 2, sourceId: inherited.documentId }),
      );
      expect(liveEntries.some((item) => item.label === branchPath)).toBe(false);

      const branchSessionId = decodeConversationSession(session.body).sessionId;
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
      const branchAction = advanceCommand(
        owner.world,
        "branch-public-scene",
        8_700_000_000n,
        null,
        { maxInputs: 1024, maxEvents: 1024 },
      );
      const advanced = await owner.submit(
        { ...branchAction, target: { ...branchAction.target, timelineId: branch } },
        { timelineId: branch },
      );
      expect(advanced.status, JSON.stringify(advanced.body)).toBe(200);
      const branchEvent = await owner.sql(
        `SELECT event_id FROM clockgrove.events WHERE timeline_id='${branch}' AND command_id='branch-public-scene' AND privacy_class='public_scene' ORDER BY simulation_time DESC,event_id LIMIT 1`,
      );
      await summary(branch, 8_700_000_000, "The branch recorded a public change.", branchEvent);
      const [branchSummary] = await readShared(branch);
      expect(branchSummary?.content).toContain(branchEvent);
      expect(branchSummary?.documentId).not.toBe(initial!.documentId);
      expect(await documentEntries(branch, 2)).toContainEqual(
        expect.objectContaining({
          sourceId: branchSummary!.documentId,
          version: 1,
          decision: "included",
        }),
      );
      const historical = await inspectTurn(branch, branchSessionId, 1);
      expect(historical.status).toBe(200);
      expect(
        (historical.body as ContextInspection).manifest.entries.filter(
          (entry) => entry.source === "document",
        ),
      ).toEqual(branchEntries);
      expect((await readShared(live)).map(({ documentId }) => documentId)).toEqual([
        initial!.documentId,
      ]);
      expect(
        (await documentEntries(live)).some((e) => e.sourceId === branchSummary!.documentId),
      ).toBe(false);
      expect((await policies(branch)).map(({ bindingId }) => bindingId).sort()).toEqual([
        "branch-local-binding",
        "wake-binding",
      ]);
      expect((await policies(live)).map(({ bindingId, status }) => [bindingId, status])).toEqual([
        ["wake-binding", "retired"],
        ["live-later", "active"],
      ]);
    },
    { ruleExecution: "on" },
  );
}, 240_000);
