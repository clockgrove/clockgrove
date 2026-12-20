import { CAPABILITY_REGISTRY } from "@clockgrove/application";
import type { ConversationSession } from "@clockgrove/contracts";
import type { ModelCallRecord } from "@clockgrove/model-gateway";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  actorPreparedResponder,
  RUBRIC_PILOT_MODEL,
  rubricPilotGateway,
} from "../src/actor-model.js";

// Opt-in: the hosted actor's own request through the real gateway route. `pnpm test` never sets
// CLOCKGROVE_MODEL_LIVE (and Turbo strips provider keys); model-live.yml's live-check sets both.
const key = process.env.VERCEL_AI_GATEWAY_API_KEY;
const live = process.env.CLOCKGROVE_MODEL_LIVE === "1" && Boolean(key);

afterEach(() => {
  vi.restoreAllMocks();
});

describe.skipIf(!live)("actor model route (live)", () => {
  it("answers the hosted actor's structured request with its safety identifier", async () => {
    // A refused request keeps only its status in the record; print the provider's reason, which
    // is provider text about the request's shape, never this test's prompt.
    const send = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (...args) => {
      const response = await send(...args);
      if (!response.ok)
        console.log(`provider refused: HTTP ${response.status} ${await response.clone().text()}`);
      return response;
    });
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
});
