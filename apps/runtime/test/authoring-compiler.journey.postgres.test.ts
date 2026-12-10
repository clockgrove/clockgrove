import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/application";
import { expect, it } from "vitest";
import { nativeAuthoringFixture } from "./world-owner/authoring-workflow.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

const file = "apps/runtime/test/authoring-compiler.journey.postgres.test.ts";
it("retrieves authorized physical context and refuses invalid proposals through the real compiler gateway and validator", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file);
  await withNativeWorldOwner(async (owner) => {
    const f = await nativeAuthoringFixture(owner, "compiler-evidence");
    const call = async (output: string) => {
      const response = await owner.request("/authoring/compile", {
        ...f.scope,
        applicationRunId: "compile-1",
        now: "100",
        commandId: "compiler-test",
        request: "Move the den.",
        output,
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return decodeCanonicalNode(response.body as never) as {
        status: string;
        code?: string;
        plan?: { status: string };
        evidence: {
          compilerVersion: string;
          runId: string;
          citations: { kind: string; hash: string }[];
          calls: { callId: string; costMicrousd: number; requestSha256: string }[];
        };
      };
    };
    const stored = decodeCanonicalNode(
      JSON.parse(
        await f.truth(
          "SELECT request::text FROM clockgrove.authoring_workflows WHERE run_id='$RUN'",
        ),
      ),
    ) as { changeset: Record<string, unknown> };
    const valid = await call(JSON.stringify({ changeset: encodeCanonicalNode(stored.changeset) }));
    expect(valid.status).toBe("proposed");
    expect(valid.plan?.status).toBe("applicable");
    const refused = await call(
      JSON.stringify({ changeset: encodeCanonicalNode({ unexpected: "refused" }) }),
    );
    expect(refused.status).toBe("proposed");
    expect(refused.plan?.status).toBe("refused");
    expect(refused.evidence.compilerVersion).toBe("world-changeset@1");
    expect(refused.evidence.runId).toBe("compile-1");
    expect(refused.evidence.citations.map((c) => c.kind)).toEqual([
      "physical-world",
      "installed-authoring",
    ]);
    expect(refused.evidence.calls.map((call) => call.callId)).toEqual([
      "compile-1:compiler:0",
      "compile-1:compiler:1",
    ]);
    expect(refused.evidence.calls[0]).toMatchObject({
      callId: "compile-1:compiler:0",
      costMicrousd: 0,
    });
    expect(refused.evidence.calls[0]!.requestSha256).toMatch(/^[a-f0-9]{64}$/u);
    const malformed = await call('{"unexpected":true}');
    expect(malformed.status).toBe("refused");
    expect(malformed.code).toBe("invalid_output");
    expect(malformed.evidence.calls.map((c) => c.callId)).toEqual([
      "compile-1:compiler:0",
      "compile-1:compiler:1",
    ]);
    expect(await f.truth("SELECT count(*) FROM clockgrove.timelines WHERE kind='branch'")).toBe(
      "0",
    );
  });
}, 30000);
