import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  type DocumentChangeReceipt,
  decodeBeliefRevised,
  decodeBrowserScope,
  decodeOpaqueId,
  type SimTimeMs,
} from "@clockgrove/contracts";
import { beliefIdOf, beliefRevisionId, canonicalBytes } from "@clockgrove/kernel";
import { PolicyBindingNotFoundError, PostgreSqlPolicyBindings } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import type { PolicyBindingsView } from "../src/policy-bindings.js";
import { grantPolicyAccess } from "./policy-wake-fixture.js";
import { advanceCommand, withClient } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/policy-bindings.postgres.test.ts";
const ACTOR = "fixture.keeper";
const PATH = "skills/snack-dish/SKILL.md";
const DAY = 86_400_000;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

it("adopts immutable actor policy evidence and derives validity through governed HTTP inspection and retirement", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", { prepare: grantPolicyAccess });
    return;
  }
  await withNativeWorldOwner(async (owner) => {
    const post = (path: string, fields: object) =>
      owner.request(path, { schemaVersion: 1, ...owner.scope, ...fields });
    const change = async (content: string, version?: number) => {
      const response = await owner.request("/v1/runtime/actor-documents/change", {
        version: 1,
        ...owner.scope,
        actorId: ACTOR,
        changeSetId: `binding-source-${version ?? 0}`,
        operations: [
          version === undefined
            ? { op: "create", path: PATH, content }
            : { op: "patch", path: PATH, expectedVersion: version, content },
        ],
      });
      expect(response.status).toBe(200);
      return (response.body as DocumentChangeReceipt).documents[0]!.documentId;
    };
    const lookup = (actorId = ACTOR) => post("/v1/runtime/policy-bindings", { actorId });
    const inspect = async () => {
      const response = await lookup();
      expect(response.status).toBe(200);
      return (response.body as PolicyBindingsView).bindings;
    };
    const states = async () =>
      (await inspect()).map(({ bindingId, status, ...rest }) => [
        bindingId,
        status,
        "reason" in rest ? rest.reason : null,
      ]);
    const now = BigInt(
      await owner.sql("SELECT simulation_time FROM clockgrove.partition_states LIMIT 1"),
    );
    const { spaceId, ...timeline } = decodeBrowserScope(owner.scope);
    const scope = { ...timeline, actorId: decodeOpaqueId(ACTOR, "ObjectId") };
    const readStored = () =>
      withClient(
        owner.fixture.environment,
        (client) =>
          new PostgreSqlPolicyBindings(client).read(
            {
              tenantId: scope.tenantId,
              principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
              privacyCeiling: { version: 1, allowedCategories: ["private_cognition"] },
            },
            { ...scope, spaceId },
          ),
        owner.fixture.database,
      );
    expect(await inspect()).toEqual([]);
    expect(await readStored()).toEqual([]);
    expect((await lookup("fixture.absent-actor")).status).toBe(404);
    const emptyBindings = { status: 200, body: { bindings: [] } };
    // The companion moves from the neighborhood into its den on the first physical step.
    expect(await lookup("fixture.companion")).toMatchObject(emptyBindings);
    const stepped = await owner.submit(
      advanceCommand(owner.world, "binding-scope-step", now + 1n, null),
    );
    expect(stepped.status, JSON.stringify(stepped.body)).toBe(200);
    expect((await lookup("fixture.companion")).status).toBe(404);
    const sessionActor = "fixture.cedar";
    const opened = await owner.request(
      "/v1/runtime/conversations/create",
      { version: 1, ...owner.scope, actorId: sessionActor },
      "local-reader-session",
    );
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    const revision = BigInt(
      await owner.sql("SELECT revision FROM clockgrove.partition_states LIMIT 1"),
    );
    const removed = await owner.submit({
      ...advanceCommand(owner.world, "retire-session-actor", now + 1n, revision),
      type: "object.retire",
      payload: { schemaVersion: 1, objectId: sessionActor, disposition: "discard" },
    });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(await lookup(sessionActor)).toMatchObject(emptyBindings);
    const proposition = {
      subject: "fixture.snack-dish",
      relation: "relieves-hunger",
      object: ACTOR,
    } as const;
    const BELIEF = beliefIdOf(scope.worldId, ACTOR, proposition);
    const EVIDENCE = beliefIdOf(scope.worldId, ACTOR, {
      ...proposition,
      subject: "fixture.cistern",
    });
    const seedBelief = async (
      beliefId: string,
      revision: number,
      confidence: number,
      status = "active",
    ) => {
      const eventId = beliefRevisionId(beliefId, scope.timelineId, revision);
      const value = decodeBeliefRevised({
        beliefId,
        revision,
        confidence,
        status,
        proposition:
          beliefId === BELIEF ? proposition : { ...proposition, subject: "fixture.cistern" },
        previousRevisionId:
          revision === 1 ? null : beliefRevisionId(beliefId, scope.timelineId, revision - 1),
        episodeId: `episode-binding-${sha(beliefId)}`,
        evidence: status === "active" ? "supports" : "contradicts",
        simulationTime: Number(now),
        provenance: {
          ownerActorId: ACTOR,
          acquisition: "direct-perception",
          epistemic: "direct",
          policyVersion: "fixture-policy@1",
          modelVersion: "none",
          sources: [{ kind: "event", id: "fixture-observation", revision: 1 }],
        },
      });
      const payload = JSON.stringify(value);
      const payloadHash = createHash("sha256").update(canonicalBytes(value)).digest("hex");
      await owner.sql(`INSERT INTO clockgrove.cognitive_events
        (tenant_id, world_id, timeline_id, actor_id, actor_sequence, event_id, event_type,
         schema_version, simulation_time, privacy_class, payload, payload_hash, principal_id,
         command_id, authority_decision_id)
        SELECT '${scope.tenantId}', '${scope.worldId}', '${scope.timelineId}', '${ACTOR}',
          coalesce((SELECT max(actor_sequence) FROM clockgrove.cognitive_events WHERE actor_id='${ACTOR}'),0)+1,
          '${eventId}', 'BeliefRevised', 2, ${now}, 'private_cognition', '${payload}'::jsonb,
          'sha256:${payloadHash}', 'system:world:${scope.worldId}', command_id, authority_decision_id
        FROM clockgrove.authority_decisions LIMIT 1;
        INSERT INTO clockgrove.actor_beliefs
          (tenant_id,world_id,timeline_id,actor_id,belief_id,revision,revision_event_id,confidence,status,payload,principal_id)
        VALUES ('${scope.tenantId}','${scope.worldId}','${scope.timelineId}','${ACTOR}',
          '${beliefId}',${revision},'${eventId}',${confidence},'${status}','${payload}'::jsonb,'system:world:${scope.worldId}')
        ON CONFLICT (tenant_id,timeline_id,actor_id,belief_id) DO UPDATE SET
          revision=excluded.revision,revision_event_id=excluded.revision_event_id,
          confidence=excluded.confidence,status=excluded.status,payload=excluded.payload;`);
    };
    await seedBelief(BELIEF, 1, 7500);
    await seedBelief(EVIDENCE, 1, 8000);
    const content = (
      await readFile(
        new URL(
          "../../../packages/kernel/test/fixtures/compiled-policy/skills/snack-dish/SKILL.md",
          import.meta.url,
        ),
        "utf8",
      )
    )
      .replace("- document:fixture-goals@1", `- belief:${EVIDENCE}@1`)
      .replace(
        "learned:belief:48c68890c9bc72810c331fce4e0547713f0c0e49fbbb19fd2012c7d02afc7dc0@1",
        `learned:${BELIEF}@1`,
      );
    const documentId = await change(content);
    const adopt = (bindingId: string, sourceVersion = 1) =>
      owner.withSqlClient((client) =>
        new PostgreSqlPolicyBindings(client).adopt({
          scope,
          bindingId,
          sourceDocumentId: documentId,
          sourceVersion,
          adoptedAt: now as SimTimeMs,
          grantedCapabilities: ["perception.list"],
        }),
      );
    const first = await adopt("binding-1");
    expect(first).toMatchObject({ status: "adopted", bindingId: "binding-1" });
    const [binding] = await inspect();
    expect(binding).toMatchObject({
      ...scope,
      bindingId: "binding-1",
      status: "active",
      source: { documentId, path: PATH, version: 1, sourceHash: sha(content) },
      confidence: 8000,
      adoptedAt: now.toString(),
      expiresAt: (now + BigInt(DAY)).toString(),
      beliefCitations: [
        {
          beliefId: BELIEF,
          revision: 1,
          confidence: 7500,
          eventId: beliefRevisionId(BELIEF, scope.timelineId, 1),
        },
        {
          beliefId: EVIDENCE,
          revision: 1,
          confidence: 8000,
          eventId: beliefRevisionId(EVIDENCE, scope.timelineId, 1),
        },
      ].sort((a, b) => a.beliefId.localeCompare(b.beliefId)),
    });
    expect(binding!.validityEnvelope).toEqual([
      "array",
      [
        [
          "record",
          [
            [
              "bands",
              [
                "array",
                [
                  ["string", "2"],
                  ["string", "3"],
                ],
              ],
            ],
            ["feature", ["string", "hunger"]],
            ["kind", ["string", "need"]],
            ["name", ["string", "appetite"]],
          ],
        ],
        [
          "record",
          [
            [
              "bands",
              [
                "array",
                [
                  ["string", "no"],
                  ["string", "yes"],
                ],
              ],
            ],
            ["kind", ["string", "perceived"]],
            ["name", ["string", "visible"]],
            ["targetObjectId", ["string", "fixture.snack-dish"]],
          ],
        ],
        [
          "record",
          [
            ["bands", ["array", [["string", "3"]]]],
            ["beliefRef", ["string", `learned:${BELIEF}@1`]],
            ["kind", ["string", "belief-confidence"]],
            ["name", ["string", "familiar"]],
          ],
        ],
      ],
    ]);
    expect(await adopt("binding-2")).toMatchObject({
      status: "adopted",
      artifactHash: binding!.artifactHash,
    });
    expect(await owner.sql("SELECT count(*) FROM clockgrove.compiled_policy_artifacts")).toBe("1");
    expect(await states()).toEqual([
      ["binding-1", "stale", "source-superseded"],
      ["binding-2", "active", null],
    ]);
    await change(`${content}\n`, 1);
    expect(await adopt("binding-1")).toEqual(first);
    expect(await adopt("binding-1", 2)).toEqual({ status: "refused", code: "binding_reused" });
    expect(await states()).toEqual([
      ["binding-1", "stale", "source-superseded"],
      ["binding-2", "stale", "source-superseded"],
    ]);
    expect(await adopt("binding-3", 2)).toMatchObject({ status: "adopted" });
    await seedBelief(BELIEF, 2, 8500);
    expect((await states()).at(-1)).toEqual(["binding-3", "active", null]);
    await seedBelief(EVIDENCE, 2, 7000);
    expect((await states()).at(-1)).toEqual(["binding-3", "stale", "belief-contradicted"]);
    await seedBelief(EVIDENCE, 3, 9000, "contradicted");
    expect((await states()).at(-1)).toEqual(["binding-3", "stale", "belief-contradicted"]);
    await seedBelief(EVIDENCE, 4, 9500);
    await owner.sql(
      `UPDATE clockgrove.partition_states SET simulation_time=${now + BigInt(DAY) - 1n}`,
    );
    expect((await states()).at(-1)).toEqual(["binding-3", "active", null]);
    await owner.sql(`UPDATE clockgrove.partition_states SET simulation_time=${now + BigInt(DAY)}`);
    expect((await states()).at(-1)).toEqual(["binding-3", "expired", null]);
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:actor-govern')",
    );
    const retire = () =>
      post("/v1/runtime/policy-binding-retire", { actorId: ACTOR, bindingId: "binding-3" });
    expect((await retire()).status).toBe(403);
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:actor-govern')",
    );
    const retirement = await retire();
    expect(retirement.status).toBe(200);
    expect(retirement.body).toMatchObject({
      bindingId: "binding-3",
      status: "retired",
      retiredBy: "principal-runtime",
    });
    expect(await retire()).toEqual(retirement);
    expect(await owner.sql("SELECT count(*) FROM clockgrove.actor_policy_retirements")).toBe("1");
    await seedBelief(BELIEF, 3, 1000, "contradicted");
    expect((await states()).at(-1)).toEqual(["binding-3", "retired", null]);
    await owner.sql(
      "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-inspect')",
    );
    expect((await lookup()).status).toBe(403);
    await expect(readStored()).rejects.toBeInstanceOf(PolicyBindingNotFoundError);
    await owner.sql(`UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-inspect'),
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}'`);
    expect((await lookup()).status).toBe(403);
    await expect(readStored()).rejects.toBeInstanceOf(PolicyBindingNotFoundError);
  });
});
