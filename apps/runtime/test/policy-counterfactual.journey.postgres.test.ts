import { expect, it } from "vitest";
import { readWorldMcpTool } from "../src/world-mcp-reads.js";
import {
  adoptStayPolicy,
  configurePolicyWake,
  grantPolicyAccess,
  MEMBER,
} from "./policy-wake-fixture.js";
import { forkAsAuthor as fork } from "./world-owner/author-fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/policy-counterfactual.journey.postgres.test.ts";

it("replays a retained policy decision for its preview author and withholds it after revocation", async () => {
  if (!isNativeWorldOwnerChild()) {
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", { prepare: grantPolicyAccess });
    return;
  }
  await withNativeWorldOwner(
    async (owner) => {
      const { configuration, post } = await configurePolicyWake(owner);
      await adoptStayPolicy(owner);
      await post("wake", {
        wake: {
          configurationId: configuration.id,
          causalRoot: "preview-covered",
          reason: { kind: "heartbeat", heartbeatId: configuration.id },
          evidence: "preview-covered",
        },
      });
      await expect
        .poll(() =>
          owner.sql(
            "SELECT count(*) FROM clockgrove.actor_activations WHERE causal_root='preview-covered' AND status='completed'",
          ),
        )
        .toBe("1");
      const step = JSON.parse(
        await owner.sql(
          "SELECT json_build_object('runId',run_id,'evaluationId',evaluation_id) FROM clockgrove.run_steps WHERE kind='policy_evaluation'",
        ),
      );
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author') WHERE NOT ('runtime:world-author'=ANY(grants))",
      );
      const preview = await fork(owner, "policy-comparison");
      const input = {
        version: 1,
        ...owner.scope,
        ...step,
        previewTimelineId: preview.branchTimelineId,
        interventions: [{ kind: "policy-input", field: "appetite", value: 7500 }],
      };
      const compare = async () => {
        const result = await readWorldMcpTool(
          {
            fetch: async (request) => {
              const response = await owner.request(
                new URL(request.url).pathname,
                await request.json(),
                MEMBER,
              );
              return Response.json(response.body, { status: response.status });
            },
          },
          { name: "decision_counterfactual", arguments: input },
          MEMBER,
        );
        return { status: result.status, body: result.ok ? result.value : result };
      };
      const response = await compare();
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body).toMatchObject({
        status: "compared",
        privacyClass: "private_cognition",
        selection: "unchanged",
        previewTimelineId: preview.branchTimelineId,
        actual: { label: "actual", evaluation: { outcome: { proposal: { kind: "stay" } } } },
        hypothetical: {
          label: "hypothetical",
          evaluation: { inputManifest: { values: { appetite: 7500 } } },
        },
      });
      const evidence = () =>
        owner.sql(
          "SELECT string_agg(timeline_id,'/') FROM clockgrove.inspector_accesses WHERE subject='counterfactual-why' AND decision='allow'",
        );
      expect(await evidence()).toBe(preview.branchTimelineId);
      expect(
        await owner.sql(
          "SELECT entry_id::jsonb->>'evaluationId' FROM clockgrove.inspector_accesses WHERE subject='counterfactual-why'",
        ),
      ).toBe(step.evaluationId);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling=jsonb_set(privacy_ceiling,'{allowedCategories}',(privacy_ceiling->'allowedCategories') - 'private_cognition')`,
      );
      const hidden = await compare();
      expect(hidden.body).toEqual({
        status: "unavailable",
        reason: "source-or-preview-unavailable",
      });
      expect(await evidence()).toBe(preview.branchTimelineId);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling=jsonb_set(privacy_ceiling,'{allowedCategories}',(privacy_ceiling->'allowedCategories') || '["private_cognition"]'::jsonb)`,
      );
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-author')",
      );
      const withheld = await compare();
      expect(withheld.status).toBe(200);
      expect(withheld.body).toEqual({
        status: "unavailable",
        reason: "source-or-preview-unavailable",
      });
      expect(await evidence()).toBe(preview.branchTimelineId);
    },
    { modelRoutes: false },
  );
}, 180_000);
