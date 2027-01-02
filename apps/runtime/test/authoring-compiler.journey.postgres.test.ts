// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: Compiler service retrieves authorized native world context and refuses malformed
//   structured and v1 proposals without creating a branch.
import {
  type AuthoringWorkflowSnapshot,
  decodeCanonicalNode,
  encodeCanonicalNode,
} from "@clockgrove/application";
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
    const valid = await call(
      JSON.stringify({ changeset: JSON.stringify(encodeCanonicalNode(stored.changeset)) }),
    );
    expect(valid.status).toBe("proposed");
    expect(valid.plan?.status).toBe("applicable");
    const refused = await call(
      JSON.stringify({ changeset: JSON.stringify(encodeCanonicalNode({ unexpected: "refused" })) }),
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
    const proposal = {
      ...stored.changeset,
      source: { kind: "compiler", authorRef: "principal-runtime" },
      compiler: { name: "world-changeset", version: "1" },
    };
    const workflow = async (id: string, edit: Record<string, unknown>) => {
      const output = JSON.stringify({
        changeset: JSON.stringify(encodeCanonicalNode({ ...proposal, changesetId: id, ...edit })),
      });
      const invoke = async (route: string) => {
        const response = await owner.request(`/authoring/${route}`, {
          ...f.scope,
          applicationRunId: id,
          commandId: `${id}:${route}`,
          now: "101",
          request: id,
          output,
        });
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        return decodeCanonicalNode(response.body as never) as AuthoringWorkflowSnapshot;
      };
      expect((await invoke("register-compiler")).state).toBe("requested");
      return invoke("run");
    };
    for (const [id, text] of [
      ["two-dens", "Which den do you mean?"],
      ["pond-location", "Where should the pond go?"],
    ]) {
      const question = {
        id: "q1",
        text,
        options: [
          { id: "one", label: "First" },
          { id: "two", label: "Second" },
        ],
        answer: null,
      };
      const result = await workflow(id!, {
        operations: [],
        requiredGrants: [],
        questions: [question],
      });
      expect(result.state).toBe("clarification_wait");
      const receipt = JSON.parse(
        await owner.sql(
          `SELECT event->>'compilation' FROM clockgrove.authoring_workflow_transitions WHERE run_id='${id}' AND event ? 'compilation'`,
        ),
      );
      expect(
        (decodeCanonicalNode(receipt.changeset) as { questions: unknown[]; operations: unknown[] })
          .questions,
      ).toEqual([question]);
      expect(
        (decodeCanonicalNode(receipt.changeset) as { operations: unknown[] }).operations,
      ).toEqual([]);
    }
    for (const [id, edit] of [
      ["unknown-field", { unexpected: true }],
      [
        "unknown-reference",
        {
          operations: [
            {
              opId: "missing",
              action: "seed",
              kind: "resource",
              entityId: { id: "unknown-entity" },
              quantity: 1n,
            },
          ],
        },
      ],
      [
        "rule-cycle",
        {
          requiredGrants: [{ grant: "world.author.rules" }],
          operations: [
            {
              opId: "cyclic",
              action: "create",
              target: "rule",
              id: "cyclic",
              symbol: null,
              rule: {
                schemaVersion: 1,
                id: "cyclic",
                version: 1,
                trigger: { kind: "event", eventType: "weather.changed", eventVersion: 2 },
                condition: null,
                bindings: [],
                budget: { cooldownMs: 0n, maxDepth: 2, maxFanout: 1 },
                intents: [
                  {
                    commandType: "world.weather.set",
                    commandVersion: 2,
                    payload: { rainIntensity: { op: "literal", type: "integer", value: 6700n } },
                  },
                ],
              },
            },
          ],
        },
      ],
    ] as const) {
      expect((await workflow(id, edit)).state).toBe("rejected");
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.authoring_workflow_transitions WHERE run_id='${id}' AND event ? 'compilation'`,
        ),
      ).toBe("1");
    }
    expect(await f.truth("SELECT count(*) FROM clockgrove.timelines WHERE kind='branch'")).toBe(
      "0",
    );
    const preview = await workflow("valid-compiler", {});
    expect(preview.state).toBe("review_wait");
    const receipt = JSON.parse(
      await owner.sql(
        "SELECT event->>'compilation' FROM clockgrove.authoring_workflow_transitions WHERE run_id='valid-compiler' AND event ? 'compilation'",
      ),
    );
    expect(receipt.evidence.compilerVersion).toBe("world-changeset@1");
    expect(receipt.evidence.runId).toBe("valid-compiler:1:compiling");
    expect(receipt.evidence.calls[0].requestSha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(receipt.evidence.calls[0].costMicrousd).toBe(0);
    expect(receipt.evidence.citations.map((c: { kind: string }) => c.kind)).toEqual([
      "physical-world",
      "installed-authoring",
    ]);
  });
}, 30000);

it("retries a genuinely interrupted compiler from its durable state without applying an unreviewed proposal", async () => {
  if (!isNativeWorldOwnerChild()) return runNativeWorldOwnerProcess(file);
  await withNativeWorldOwner(async (owner) => {
    const f = await nativeAuthoringFixture(owner, "compiler-interruption-source");
    const stored = decodeCanonicalNode(
      JSON.parse(
        await f.truth(
          "SELECT request::text FROM clockgrove.authoring_workflows WHERE run_id='$RUN'",
        ),
      ),
    ) as { changeset: Record<string, unknown> };
    const id = "interrupted-compiler";
    const request = {
      ...f.scope,
      applicationRunId: id,
      commandId: id,
      now: "200",
      request: "Author reviewed rain without changing live weather.",
      output: JSON.stringify({
        changeset: JSON.stringify(
          encodeCanonicalNode({
            ...stored.changeset,
            changesetId: id,
            source: { kind: "compiler", authorRef: "principal-runtime" },
            compiler: { name: "world-changeset", version: "1" },
          }),
        ),
      }),
    };
    const invoke = (route: string, extra: object = {}) =>
      owner.request(`/authoring/${route}`, { ...request, ...extra });
    expect((await invoke("register-compiler")).status).toBe(200);
    const started = await invoke("step");
    expect(started.status).toBe(200);
    expect(decodeCanonicalNode(started.body as never)).toMatchObject({ state: "compiling" });
    const physical = await owner.sql(
      "SELECT state_hash || document::text FROM clockgrove.partition_states ORDER BY partition_id",
    );
    const failed = await invoke("interrupt", { effect: "compile" });
    expect(failed.status).toBe(500);
    expect(failed.body).toMatchObject({ error: "Error: lost native effect acknowledgement" });
    expect(
      await owner.sql(
        "SELECT snapshot->>'state' FROM clockgrove.authoring_workflows WHERE run_id='interrupted-compiler'",
      ),
    ).toBe("compiling");
    const count = () =>
      owner.sql(
        "SELECT count(*) FROM clockgrove.authoring_workflow_transitions WHERE run_id='interrupted-compiler' AND event ? 'compilation'",
      );
    expect(await count()).toBe("0");
    expect(await owner.sql("SELECT count(*) FROM clockgrove.timelines WHERE kind='branch'")).toBe(
      "0",
    );
    expect(
      await owner.sql(
        "SELECT state_hash || document::text FROM clockgrove.partition_states ORDER BY partition_id",
      ),
    ).toBe(physical);
    const recovered = await invoke("step");
    expect(recovered.status).toBe(200);
    expect(decodeCanonicalNode(recovered.body as never)).toMatchObject({ state: "validating" });
    const receipt = JSON.parse(
      await owner.sql(
        "SELECT event->>'compilation' FROM clockgrove.authoring_workflow_transitions WHERE run_id='interrupted-compiler' AND event ? 'compilation'",
      ),
    );
    expect(receipt.status).toBe("proposed");
    expect(receipt.evidence.compilerVersion).toBe("world-changeset@1");
    expect(receipt.evidence.runId).toBe("interrupted-compiler:1:compiling");
    expect(receipt.evidence.calls.map((call: { callId: string }) => call.callId)).toEqual([
      "interrupted-compiler:1:compiling:compiler:0",
    ]);
    expect(await count()).toBe("1");
    expect(await owner.sql("SELECT count(*) FROM clockgrove.timelines WHERE kind='branch'")).toBe(
      "0",
    );
    expect(
      await owner.sql(
        "SELECT state_hash || document::text FROM clockgrove.partition_states ORDER BY partition_id",
      ),
    ).toBe(physical);
  });
}, 30000);
