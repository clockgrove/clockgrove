import { CAPABILITY_REGISTRY } from "@clockgrove/application";
import type { ConversationSession } from "@clockgrove/contracts";
import type { ModelCallRecord } from "@clockgrove/model-gateway";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ACTOR_ALIAS,
  actorPreparedResponder,
  RUBRIC_PILOT_MODEL,
  rubricPilotGateway,
} from "../src/actor-model.js";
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
  it("answers the hosted actor's structured request and parses its proposed command", async () => {
    printRefusals();
    // The composition the Worker builds for the pilot actor: its aliases, adapters and the
    // per-principal safety identifier keyed by a signing secret.
    const gateway = rubricPilotGateway(key as string, "live-check-signing-secret");
    const records: ModelCallRecord[] = [];
    const prepare = actorPreparedResponder({
      researchEnabled: true,
      configuration: RUBRIC_PILOT_MODEL,
      gateway,
      // The pilot's own actor-command policy, so the prompt asks for the command's JSON text.
      grants: () =>
        CAPABILITY_REGISTRY.grantsFor(["runtime:world-observe", "runtime:world-command"], {
          commands: ["world.weather.set"],
          callsPerTurn: 1,
        }),
      perceive: async () => undefined,
      recordCall: async (_participant, _session, _runId, record) => void records.push(record),
    });
    const session = {
      sessionId: "live-check-session",
      actorId: "beacon.pilot",
      participants: [{ principalId: "principal-live-check", personaId: "persona-live-check" }],
      scope: { tenantId: "tenant-live-check", worldId: "world-live-check" },
    } as unknown as ConversationSession;
    const step = await prepare(session, 1, "Please make it rain.", "Please make it rain.", {
      runId: "run-live-check",
    });
    const answered = await step.send();
    expect(answered.outcomeCode, JSON.stringify(records.at(-1)?.attempts)).toBeUndefined();
    expect(answered.text.length).toBeGreaterThan(0);
    // The real model's input JSON text, parsed by the runtime into the proposal's input object.
    expect(answered.command).toMatchObject({
      capability: "world.command",
      input: { type: "world.weather.set", rainIntensity: expect.any(String) },
    });
    expect(records.at(-1)?.attempts.at(-1)).toMatchObject({
      routeId: "vercel-ai-gateway/claude-opus-5.5",
      outcome: "completed",
    });
  });

  it("accepts every structured-output schema the runtime sends", async () => {
    printRefusals();
    const gateway = rubricPilotGateway(key as string, "live-check-signing-secret");
    // Concurrently: the pilot alias's budget covers every reservation at once.
    const answered = Object.fromEntries(
      await Promise.all(
        Object.entries(STRUCTURED_OUTPUTS).map(async ([name, schema]) => {
          const outcome = await gateway.generateObject({
            alias: ACTOR_ALIAS,
            callId: `live-check-schema-${name}`,
            attribution,
            system: "Return one short example that fits the response format.",
            messages: [{ role: "user", text: "Example." }],
            schema,
          });
          // The provider took the schema and answered; whether a made-up example passes the
          // caller's own validation is not this check's claim.
          return [name, outcome.record.attempts.map((attempt) => attempt.outcome).join(",")];
        }),
      ),
    );
    expect(answered).toEqual(
      Object.fromEntries(
        Object.keys(STRUCTURED_OUTPUTS).map((name) => [
          name,
          expect.stringMatching(/^(completed|invalid_output)$/u),
        ]),
      ),
    );
  });
});
