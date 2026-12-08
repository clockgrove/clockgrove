import {
  type DocumentVersionView,
  decodeBrowserScope,
  decodeOpaqueId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import { PostgreSqlActorDocuments, PostgreSqlPolicyBindings } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import type { PolicyBindingsView } from "../src/policy-bindings.js";
import { adoptStayPolicy, grantPolicyAccess } from "./policy-wake-fixture.js";
import { forkFixtureWorld } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/branch-documents-policies.journey.postgres.test.ts";
const actorId = "fixture.keeper";
const path = "skills/policy/SKILL.md";

it("reads its own timeline's documents and policy adoptions through the public inspectors", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", { prepare: grantPolicyAccess });
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const { timelineId: live } = decodeBrowserScope(owner.scope);
    await owner.sql(
      `UPDATE clockgrove.world_memberships SET grants=grants || ARRAY['runtime:world-author'] WHERE timeline_id='${live}'`,
    );
    const inherited = await adoptStayPolicy(owner, actorId);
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
      const response = await call(timelineId, "/v1/runtime/policy-bindings", { schemaVersion: 1 });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return (response.body as PolicyBindingsView).bindings;
    };
    expect((await read(live)).body).toMatchObject({ documentId: inherited.documentId, version: 1 });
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
    expect((await policies(branch)).map(({ bindingId }) => bindingId).sort()).toEqual([
      "branch-local-binding",
      "wake-binding",
    ]);
    expect((await policies(live)).map(({ bindingId, status }) => [bindingId, status])).toEqual([
      ["wake-binding", "retired"],
      ["live-later", "active"],
    ]);
  });
}, 240_000);
