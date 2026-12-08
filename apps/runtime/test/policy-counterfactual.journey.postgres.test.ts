import { decodeRecordedWhy } from "@clockgrove/contracts";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it } from "vitest";
import {
  adoptStayPolicy,
  configurePolicyWake,
  grantPolicyAccess,
  MEMBER,
} from "./policy-wake-fixture.js";
import { fork } from "./timeline-fork-fixture.js";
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
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author') WHERE NOT ('runtime:world-author'=ANY(grants))",
      );
      const beforeDecision = await fork(owner, "before-policy-decision");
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
      const preview = await fork(owner, "policy-comparison");
      const commandId = await owner.sql(
        "SELECT command_id FROM clockgrove.decision_cognition_reads WHERE command_id LIKE 'policy-command:%'",
      );
      const why = async (previewId?: string) => {
        const response = await owner.request(
          "/v1/runtime/why",
          {
            version: 1,
            ...owner.scope,
            commandId,
            ...(previewId && { counterfactualPreviewTimelineId: previewId }),
          },
          MEMBER,
        );
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        return decodeRecordedWhy(response.body);
      };
      const publicWhy = await why();
      expect(publicWhy.privacyClass).toBe("public_scene");
      expect(await why(preview.branchTimelineId)).toEqual(publicWhy);
      const input = {
        version: 1,
        ...owner.scope,
        ...step,
        previewTimelineId: preview.branchTimelineId,
        interventions: [{ kind: "policy-input", field: "appetite", value: 7500 }],
      };
      const compare = async (request: Record<string, unknown> = input) => {
        const client = new Client(
          { name: "preview-author", version: "1.0.0" },
          { versionNegotiation: { mode: { pin: "2026-07-28" } } },
        );
        try {
          await client.connect(
            new StreamableHTTPClientTransport(new URL("https://runtime.example.test/mcp"), {
              authProvider: { token: () => owner.token(MEMBER) },
              fetch: (url, init) => owner.fetch(new Request(url, init)),
            }),
          );
          const result = await client.callTool({
            name: "decision_counterfactual",
            arguments: request,
          });
          expect(result.isError).not.toBe(true);
          const answer = JSON.parse((result.content as { text: string }[])[0]!.text);
          return { status: answer.status, body: answer.value };
        } finally {
          await client.close();
        }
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
      const http = await owner.request("/v1/runtime/why/counterfactual", input, MEMBER);
      expect({ status: http.status, body: http.body }).toEqual(response);
      const bothReceipts = [preview.branchTimelineId, preview.branchTimelineId].join("/");
      expect(await evidence()).toBe(bothReceipts);
      expect(await why()).toEqual(publicWhy);
      expect(await why(beforeDecision.branchTimelineId)).toEqual(publicWhy);
      expect(await why(preview.branchTimelineId)).toEqual({
        ...publicWhy,
        privacyClass: "private_cognition",
        counterfactual: {
          previewTimelineId: preview.branchTimelineId,
          evaluator: "bounded-compiled-policy",
          selection: "unchanged",
          actual: {
            label: "actual",
            outcome: "stay",
            resultHash: response.body.actual.evaluation.resultHash,
          },
          hypothetical: {
            label: "hypothetical",
            outcome: "stay",
            resultHash: response.body.hypothetical.evaluation.resultHash,
          },
        },
      });
      expect(
        (await compare({ ...input, previewTimelineId: beforeDecision.branchTimelineId })).body,
      ).toEqual({
        status: "unavailable",
        reason: "source-or-preview-unavailable",
      });
      const secondChange = { kind: "policy-input", field: "appetite", value: 1000 };
      expect(
        (await compare({ ...input, interventions: [...input.interventions, secondChange] })).body,
      ).toEqual({
        status: "unsupported",
        reason: "multiple-interventions",
      });
      expect(await evidence()).toBe(bothReceipts);
      expect(
        await owner.sql(
          "SELECT DISTINCT entry_id::jsonb->>'evaluationId' FROM clockgrove.inspector_accesses WHERE subject='counterfactual-why'",
        ),
      ).toBe(step.evaluationId);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling=jsonb_set(privacy_ceiling,'{allowedCategories}',(privacy_ceiling->'allowedCategories') - 'private_cognition')`,
      );
      const hidden = await compare();
      expect(await why(preview.branchTimelineId)).toEqual(publicWhy);
      expect(hidden.body).toEqual({
        status: "unavailable",
        reason: "source-or-preview-unavailable",
      });
      expect(await evidence()).toBe(bothReceipts);
      await owner.sql(
        `UPDATE clockgrove.world_memberships SET privacy_ceiling=jsonb_set(privacy_ceiling,'{allowedCategories}',(privacy_ceiling->'allowedCategories') || '["private_cognition"]'::jsonb)`,
      );
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=array_remove(grants,'runtime:world-author')",
      );
      const withheld = await compare();
      expect(await why(preview.branchTimelineId)).toEqual(publicWhy);
      expect(withheld.status).toBe(200);
      expect(withheld.body).toEqual({
        status: "unavailable",
        reason: "source-or-preview-unavailable",
      });
      expect(await evidence()).toBe(bothReceipts);
    },
    { modelRoutes: false },
  );
}, 180_000);
