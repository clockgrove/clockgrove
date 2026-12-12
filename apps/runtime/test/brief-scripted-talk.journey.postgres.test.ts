import { join } from "node:path";
import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  REPO_ROOT,
  readEnvelope,
  runExecutable,
  temporaryDirectory,
} from "../../../packages/simulator/test/cli/helpers.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const FILE = "apps/runtime/test/brief-scripted-talk.journey.postgres.test.ts";
it("answers generated brief scripts without attempting the configured model route", async () => {
  if (!isNativeWorldOwnerChild()) {
    const scratch = await temporaryDirectory();
    try {
      const pack = join(scratch.path, "pack");
      const generated = await runExecutable([
        "pack",
        "from-brief",
        "--brief",
        join(REPO_ROOT, "worlds/fixture/world-brief.yaml"),
        "--out",
        pack,
      ]);
      expect(readEnvelope(generated.stdout).status).toBe("ok");
      await runNativeWorldOwnerProcess(FILE, pack, {
        prepare: async (fixture) => {
          const { truthOf } = await import("./world-fixture.js");
          await truthOf(fixture)(`UPDATE clockgrove.world_memberships
            SET grants = grants || ARRAY['runtime:world-observe'],
            privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}'`);
        },
      });
    } finally {
      await scratch.dispose();
    }
    return;
  }
  await withNativeWorldOwner(
    async (owner) => {
      const post = (path: string, fields: object) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, "local-reader-session");
      const session = decodeConversationSession(
        (await post("/v1/runtime/conversations/create", { actorId: "brief.actor-1" })).body,
      );
      const answers: string[] = [];
      for (const [index, text] of [
        "fixture:model-down",
        "The keeper needs food, water or shelter from rain.",
      ].entries()) {
        const reply = await post("/v1/runtime/talk", {
          sessionId: session.sessionId,
          messageId: `line-${index}`,
          text,
        });
        expect(reply.status, JSON.stringify(reply.body)).toBe(200);
        answers.push(decodeTalkReceipt(reply.body).reply.text);
      }
      expect(answers).toEqual([
        "A mobile keeper who eats, drinks and remembers the cistern.",
        "The keeper needs food, water or shelter from rain.",
      ]);
      expect(
        await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'"),
      ).toBe("0");
      for (const [index, assignment] of [
        `privacy_ceiling = '{"version":1,"allowedCategories":["conversation"]}'`,
        `privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation"]}',
         grants = array_remove(grants, 'runtime:world-observe')`,
      ].entries()) {
        await owner.sql(`UPDATE clockgrove.world_memberships SET ${assignment}`);
        const refused = await post("/v1/runtime/talk", {
          sessionId: session.sessionId,
          messageId: `scene-denied-${index}`,
          text: "fixture:model-down",
        });
        expect(refused.status, JSON.stringify(refused.body)).toBe(404);
        expect(JSON.stringify(refused.body)).not.toContain(answers[0]);
        expect(await owner.sql("SELECT count(*) FROM clockgrove.agent_runs")).toBe("2");
        expect(
          await owner.sql("SELECT count(*) FROM clockgrove.run_steps WHERE kind='model_attempt'"),
        ).toBe("0");
      }
      // The native owner installs the configured ModelGateway with unavailable provider adapters.
      // A model-backed attempt would fail and leave a model_attempt row.
    },
    { modelRoutes: false },
  );
});
