// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4.9
// test-claim: A candidate pack changes a historical Talk preview while world history and installed
//   resources stay identical and refused previews spend nothing.
import { encodeProvisioningSource } from "@clockgrove/application";
import { decodeConversationSession } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import { previewSeedProjection } from "@clockgrove/simulator";
import { expect, it } from "vitest";
import { rewriteFixture } from "../local/showcase.js";
import { packArtifact, type TestWorld, testWorld } from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/pack-rerun.journey.postgres.test.ts";
const fixture = "fixture/reference+personality";

async function changedPack(world: TestWorld, change: "style" | "no-spaces") {
  const source = rewriteFixture(
    { ...world.source, dependencyArtifacts: [] },
    {
      base: fixture,
      rewrites: {
        "actors/keeper.json": (resource) => {
          const actor = resource as { overrides: [{ state: { communicationStyle: string } }] };
          actor.overrides[0].state.communicationStyle = "speak in couplets";
          return actor;
        },
      },
    },
  );
  if (change === "no-spaces") {
    const clock = "policies/clock.json";
    for (const key of ["spaces", "actors", "archetypes", "traits", "rules", "cognitiveSeeds"]) {
      source.manifest[key] = [];
    }
    source.manifest.policies = (source.manifest.policies as { path: string }[]).filter(
      ({ path }) => path === clock,
    );
    for (const path of Object.keys(source.resources)) {
      if (path !== clock) delete source.resources[path];
    }
  }
  const projection = await previewSeedProjection(source, {
    sha256: async (bytes) => sha256Hex(bytes),
  });
  if (!projection.ok) throw new Error(projection.error.message);
  source.manifest.expectedSeedProjectionHash = projection.value.actual;
  const { artifact } = await packArtifact(source);
  return { artifact, source: encodeProvisioningSource(source) };
}

it("rebuilds a past Talk with the candidate keeper style without installing or spending on refusals", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file, fixture);
  await withNativeWorldOwner(async (owner) => {
    const post = (path: string, fields: object) =>
      owner.request(`/v1/runtime/${path}`, { version: 1, ...owner.scope, ...fields });
    const rights = (...categories: string[]) =>
      owner.sql(`UPDATE clockgrove.world_memberships SET privacy_ceiling =
      '${JSON.stringify({ version: 1, allowedCategories: ["public_scene", "operator_evidence", ...categories] })}'`);
    await owner.sql(`UPDATE clockgrove.world_memberships SET roles = ARRAY['owner'],
      grants = grants || ARRAY['runtime:world-observe','runtime:world-inspect']`);
    await rights("conversation", "private_cognition");
    const { sessionId } = decodeConversationSession(
      (await post("conversations/create", { actorId: "fixture.keeper" })).body,
    );
    const talk = (messageId: string, text: string) => post("talk", { sessionId, messageId, text });
    expect((await talk("first", "fixture:breaker fallback")).status).toBe(200);
    const callId = await owner.sql("SELECT call_id FROM clockgrove.model_calls");
    expect((await talk("later", "later caretaker secret")).status).toBe(200);
    const bytes = () =>
      owner.sql(`SELECT jsonb_build_array(
      (SELECT jsonb_agg(e ORDER BY e.partition_id,e.partition_sequence) FROM clockgrove.events e),
      (SELECT jsonb_agg(r ORDER BY r.command_id) FROM clockgrove.command_receipts r),
      (SELECT jsonb_agg(s ORDER BY s.snapshot_id) FROM clockgrove.snapshots s),
      (SELECT jsonb_agg(i ORDER BY i.world_id) FROM clockgrove_birth.pack_installations i),
      (SELECT jsonb_agg(a ORDER BY a.pack_id) FROM clockgrove_birth.pack_artifacts a),
      (SELECT jsonb_agg(p ORDER BY p.path) FROM clockgrove_birth.pack_artifact_resources p))::text`);
    const before = await bytes();
    const pack = await changedPack(owner.world, "style");
    const rerun = (candidate: object) =>
      post("model-calls/rerun", {
        feature: "talk",
        count: 1,
        callId,
        alias: "keeper.conversation",
        pack: candidate,
      });
    expect((await rerun(pack)).body).toEqual({ status: "budget_refused" });
    expect((await post("model-calls/rerun-budget", { limitMicrousd: 10_000_000 })).status).toBe(
      200,
    );
    await rights();
    expect((await rerun(pack)).status).toBe(403);
    await rights("conversation", "private_cognition");
    const other = await testWorld();
    expect(
      (await rerun({ artifact: other.artifact, source: encodeProvisioningSource(other.source) }))
        .body,
    ).toMatchObject({
      status: "invalid_pack",
      refusal: { code: "PACK_ID_MISMATCH" },
    });
    expect((await rerun({ ...pack, artifact: owner.world.artifact })).body).toMatchObject({
      status: "invalid_pack",
      refusal: { code: "ARTIFACT_MISMATCH" },
    });
    expect((await rerun(await changedPack(owner.world, "no-spaces"))).body).toMatchObject({
      status: "invalid_pack",
      refusal: { code: "NO_SPACES" },
    });
    expect((await owner.request("/test/preview-dispatches", {})).body).toEqual([]);
    const charged = () => owner.sql("SELECT charged_microusd FROM clockgrove.rerun_budgets");
    expect(await charged()).toBe("0");
    const { body } = await rerun(pack);
    expect(body).toMatchObject({
      status: "ok",
      original: { answer: { reply: [{ text: "Good evening to you." }] } },
      reruns: [{ answer: { reply: [{ text: "Good day to you." }] }, costMicrousd: 108 }],
      requestDiff: {
        messages: {
          before: [{ text: expect.stringContaining("Communication style: warm") }],
          after: [{ text: expect.stringContaining("Communication style: speak in couplets") }],
        },
      },
    });
    const { after } = (body as { requestDiff: { messages: { after: unknown } } }).requestDiff
      .messages;
    expect((await owner.request("/test/preview-messages", {})).body).toEqual(after);
    expect(JSON.stringify(after)).toContain("fixture:breaker fallback");
    expect(JSON.stringify(after)).not.toContain("later caretaker secret");
    expect(await charged()).toBe("108");
    expect(await bytes()).toBe(before);
  });
});
