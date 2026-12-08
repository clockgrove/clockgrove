import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { forkAsFixtureMember } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { grantFixtureConversation } from "./world-owner/preview-conversation.js";

const FILE = "apps/runtime/test/preview-captured-weather.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "runs a public preview turn with a captured weather report",
  async () => {
    const prior = process.env.NATIVE_RESEARCH_ORIGIN;
    // Enables the scripted research model, with no adapter endpoint or external service.
    process.env.NATIVE_RESEARCH_ORIGIN = "offline";
    try {
      await runNativeWorldOwnerProcess(FILE, "fixture/reference+preview-weather", {
        inheritOutput: true,
      });
    } finally {
      if (prior === undefined) delete process.env.NATIVE_RESEARCH_ORIGIN;
      else process.env.NATIVE_RESEARCH_ORIGIN = prior;
    }
  },
  240000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "reads the pinned rain value through the keeper's ordinary tool conversation",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await owner.sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author','runtime:world-observe','runtime:world-inspect'])),
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'
      WHERE timeline_id='${owner.scope.timelineId}' AND principal_id='principal-runtime'`);
      const { branchTimelineId, manifest } = await forkAsFixtureMember(owner, "pinned-weather", {
        modelCallLimit: 8,
      });
      await grantFixtureConversation(owner, branchTimelineId);
      const post = (route: string, fields: object) =>
        owner.request(route, {
          version: 1,
          ...owner.scope,
          timelineId: branchTimelineId,
          ...fields,
        });
      const opened = await post("/v1/runtime/conversations/create", {
        actorId: "fixture.keeper",
      });
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      const { sessionId } = decodeConversationSession(opened.body);
      const read = async (messageId: string, observedAt: string, calls = 1) => {
        const input = {
          capturedWeather: {
            adapterId: "fixture.weather-capture",
            sourceId: "fixture.weather-mast",
            observedAt,
          },
        };
        const result = await post("/v1/runtime/talk", {
          sessionId,
          messageId,
          text: `fixture:research ${calls} inspect ${JSON.stringify(input)}`,
        });
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        return decodeTalkReceipt(result.body).reply.text;
      };
      const observedAt = "2026-01-01T00:00:04.000Z";
      const answer = await read("declared-weather", observedAt);
      expect(answer).toContain("Fixture research simulated:");
      expect(answer).toContain('"rainIntensity":7200');
      expect(answer).toContain(manifest.pack.contentHash);
      expect(answer).toContain(observedAt);
      expect(answer).toMatch(/\[tool:tool:[a-f0-9]{64}\]/u);
      expect(await read("declared-weather", observedAt)).toBe(answer);
      expect(
        await owner.sql(`SELECT count(*) FROM clockgrove.run_steps
          WHERE session_id='${sessionId}' AND kind='tool_execution' AND tool='inspect' AND outcome_code='captured_preview_read'
          AND tool_evidence->>'status'='simulated' AND output_artifact_id IS NOT NULL AND cost_microusd=0`),
      ).toBe("1");
      const missing = await read("different-weather", "2026-01-01T00:00:05.000Z");
      expect(missing).toContain("capture_unavailable");
      expect(missing).not.toContain("7200");
      const repeated = await read("one-inspection-per-turn", observedAt, 2);
      expect(repeated).toContain("capture_unavailable");
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.run_steps WHERE session_id='${sessionId}' AND kind='tool_execution' AND outcome_code='captured_preview_read'`,
        ),
      ).toBe("2");
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.effect_intents WHERE timeline_id='${branchTimelineId}'`,
        ),
      ).toBe("0");
    });
  },
  180000,
);
