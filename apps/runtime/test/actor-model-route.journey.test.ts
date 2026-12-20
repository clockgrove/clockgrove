import { CAPABILITY_REGISTRY, decodeCanonicalNode } from "@clockgrove/application";
import type { ConversationSession } from "@clockgrove/contracts";
import type { ModelCallRecord } from "@clockgrove/model-gateway";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTOR_ALIAS,
  actorPreparedResponder,
  RUBRIC_PILOT_MODEL,
  rubricPilotGateway,
} from "../src/actor-model.js";
import { AUTHORING_COMPILER_OUTPUT, authoringCompilerSystem } from "../src/authoring-compiler.js";
import { STRUCTURED_OUTPUTS } from "./structured-outputs.js";

// Opt-in: the hosted actor's own request through the real gateway route. `pnpm test` never sets
// CLOCKGROVE_MODEL_LIVE (and Turbo strips provider keys); model-live.yml's live-check sets both.
const key = process.env.VERCEL_AI_GATEWAY_API_KEY;
const live = process.env.CLOCKGROVE_MODEL_LIVE === "1" && Boolean(key);

afterEach(() => {
  vi.restoreAllMocks();
});

// A refused request keeps only its status in the record; print the provider's reason, which is
// provider text about the request's shape, never this test's prompt.
function printRefusals() {
  const send = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
    const response = await send(...args);
    if (!response.ok)
      console.log(`provider refused: HTTP ${response.status} ${await response.clone().text()}`);
    return response;
  });
}

const attribution = {
  tenantId: "tenant-live-check",
  worldId: "world-live-check",
  principalId: "principal-live-check",
  actorId: null,
  audience: { kind: "world" as const, id: "world-live-check" },
};

describe.skipIf(!live)("actor model route (live)", () => {
  it("answers the hosted actor's structured request with its safety identifier", async () => {
    printRefusals();
    // The composition the Worker builds for the pilot actor: its aliases, adapters and the
    // per-principal safety identifier keyed by a signing secret.
    const gateway = rubricPilotGateway(key as string, "live-check-signing-secret");
    const records: ModelCallRecord[] = [];
    const prepare = actorPreparedResponder({
      researchEnabled: true,
      configuration: RUBRIC_PILOT_MODEL,
      gateway,
      grants: () =>
        CAPABILITY_REGISTRY.grantsFor(["runtime:world-observe", "runtime:world-command"]),
      perceive: async () => undefined,
      recordCall: async (_participant, _session, _runId, record) => void records.push(record),
    });
    const session = {
      sessionId: "live-check-session",
      actorId: "beacon.pilot",
      participants: [{ principalId: "principal-live-check", personaId: "persona-live-check" }],
      scope: { tenantId: "tenant-live-check", worldId: "world-live-check" },
    } as unknown as ConversationSession;
    const step = await prepare(session, 1, "Who am I speaking to?", "Who am I speaking to?", {
      runId: "run-live-check",
    });
    const answered = await step.send();
    expect(answered.outcomeCode, JSON.stringify(records.at(-1)?.attempts)).toBeUndefined();
    expect(answered.text.length).toBeGreaterThan(0);
    expect(records.at(-1)?.attempts.at(-1)).toMatchObject({
      routeId: "vercel-ai-gateway/claude-opus-5.5",
      outcome: "completed",
    });
  });

  it("accepts every structured-output schema the runtime sends", async () => {
    printRefusals();
    const gateway = rubricPilotGateway(key as string, "live-check-signing-secret");
    const answered: Record<string, string | undefined> = {};
    for (const [name, schema] of Object.entries(STRUCTURED_OUTPUTS)) {
      const outcome = await gateway.generateObject({
        alias: ACTOR_ALIAS,
        callId: `live-check-schema-${name}`,
        attribution,
        system: "Return one short example that fits the response format.",
        messages: [{ role: "user", text: "Example." }],
        schema,
      });
      // The provider took the schema and answered; whether a made-up example passes the caller's
      // own validation is not this check's claim.
      answered[name] = outcome.record.attempts.map((attempt) => attempt.outcome).join(",");
    }
    expect(answered).toEqual(
      Object.fromEntries(
        Object.keys(STRUCTURED_OUTPUTS).map((name) => [
          name,
          expect.stringMatching(/^(completed|invalid_output)$/u),
        ]),
      ),
    );
  });

  it("returns an authoring changeset the compiler decodes from JSON text", async () => {
    printRefusals();
    const gateway = rubricPilotGateway(key as string, "live-check-signing-secret");
    const outcome = await gateway.generateObject({
      alias: ACTOR_ALIAS,
      callId: "live-check-authoring",
      attribution,
      // The compiler's own instructions, over a world with no installed resources.
      system: authoringCompilerSystem("principal-live-check", {
        world: {},
        commands: [],
        commandEffects: [],
        resources: [],
        base: { timelineId: "timeline-live-check", heads: [] },
      }),
      messages: [{ role: "user", text: "Note that the porch is a good place to wait out rain." }],
      schema: AUTHORING_COMPILER_OUTPUT,
    });
    expect(outcome.status, JSON.stringify(outcome.record.attempts)).toBe("completed");
    if (outcome.status !== "completed") return;
    expect(decodeCanonicalNode(JSON.parse(outcome.value.changeset))).toMatchObject({
      compiler: { name: "world-changeset", version: "1" },
    });
  });
});
