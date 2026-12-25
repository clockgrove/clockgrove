// test-tier: 2
// test-seconds: 31.7
// test-claim: Dev world scenarios run to a recorded run with the expected step sequence
// test-reason: Nightly (question 2): it proves a developer command (dev:world) end to end, our own
//   tooling, not the product.

import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, assert, beforeAll, describe, expect, it } from "vitest";
import type { WorldAccess, WorldClient } from "../../../packages/client/src/index.js";
import { readScenario, runScenario, type Scenario, type ScenarioStep } from "../local/scenario.js";

import { bundleLocalWorker } from "../local/world.js";
import { KEEPER, withScenario as launchScenario, read } from "./dev-world-scenario-fixture.js";

/** The keeper's one conversation and each of its runs, by input message, with their steps. */
async function conversation(world: WorldClient, owner: WorldAccess) {
  const listed = await world.listConversations(owner, KEEPER as never);
  if ("refused" in listed) throw new Error(listed.refused);
  expect(listed.sessions).toHaveLength(1);
  const sessionId = listed.sessions[0]!.sessionId;
  const { runs } = await read(world, owner, "/v1/runtime/runs/search", { sessionId });
  const inspected = await Promise.all(
    runs.map(async ({ runId }: { runId: string }) =>
      (await read(world, owner, "/v1/runtime/runs/inspect", { runId })).runs.find(
        (run: { runId: string }) => run.runId === runId,
      ),
    ),
  );
  return {
    sessionId,
    runs: Object.fromEntries(
      inspected.map((run) => [
        run.inputMessageId,
        {
          status: run.status,
          steps: run.steps.map(
            (step: { kind: string; status: string; outcomeCode: string | null }) =>
              `${step.kind}/${step.status}/${step.outcomeCode ?? "none"}`,
          ),
        },
      ]),
    ),
  };
}

// Each fixture scenario starts through the command and is read back through @clockgrove/client.
// The worlds run side by side, each with its own cluster and port.
describe.concurrent("pnpm dev:world --scenario", () => {
  let workerScript: string;
  beforeAll(async () => {
    const directory = await mkdtemp(join(tmpdir(), "scenario-worker-"));
    const cleanup = () => rm(directory, { recursive: true, force: true });
    try {
      workerScript = await bundleLocalWorker(directory);
      return cleanup;
    } catch (error) {
      await cleanup();
      throw error;
    }
  });
  const withScenario: typeof launchScenario = (scenario, use, alias) =>
    launchScenario(scenario, use, alias, workerScript);

  it("showcase: prepares the same captured research starting conditions for one seed", async ({
    expect,
  }) => {
    const state = (alias: boolean) =>
      withScenario(
        "showcase",
        async (world, owner, ready) => {
          expect(ready.scenario).toBe("showcase");
          expect(ready.seed).toBe("scenario-tests");
          const { clock, feed, revision } = await read(
            world,
            owner,
            "/v1/runtime/world-status",
            {},
          );
          expect({ clock, feed, revision }).toMatchObject({
            clock: {
              simulationTime: "9762950000",
              day: "113",
              timeOfDayMs: "86150000",
              runState: "paused",
            },
            feed: [],
            revision: "0",
          });
          const { installations } = await read(world, owner, "/v1/runtime/mcp/list", {
            commandId: "showcase-inspect",
          });
          expect(installations).toHaveLength(1);
          const [installed] = installations;
          expect(installed).toMatchObject({
            installation_id: "fixture",
            url: "https://mcp.fixture.clockgrove.test/static",
            status: "active",
          });
          expect(installed.snapshot.candidates).toHaveLength(1);
          const [lookup] = installed.snapshot.candidates;
          expect([lookup.kind, lookup.metadata.name]).toEqual(["tool", "lookup"]);
          expect(installed.reviews).toEqual({
            [lookup.id]: {
              schemaHash: lookup.schemaHash,
              protocolVersion: "2025-11-25",
              reviewer: "principal-runtime",
              effectClass: "read",
              enabled: true,
            },
          });
          expect(installed.bindings).toHaveLength(1);
          const { tenantId, worldId, timelineId, ...binding } = installed.bindings[0];
          expect({ tenantId, worldId, timelineId }).toEqual({
            tenantId: owner.scope.tenantId,
            worldId: owner.scope.worldId,
            timelineId: owner.scope.timelineId,
          });
          expect(binding).toEqual({
            bindingId: "showcase-keeper",
            installationId: "fixture",
            candidateId: lookup.id,
            schemaHash: lookup.schemaHash,
            protocolVersion: "2025-11-25",
            scopeType: "actor",
            scopeId: KEEPER,
            effect: "allow",
            enabled: true,
            constraints: { callsPerTurn: 1, effectClasses: ["read"], budgetMicrousd: 250000 },
          });
          const { sessionId, runs } = await conversation(world, owner);
          expect(runs).toEqual({});
          const transcript = await world.readConversation(owner, sessionId);
          if ("refused" in transcript) throw new Error(transcript.refused);
          expect(transcript.messages).toEqual([]);
          expect(transcript.session).toMatchObject({
            actorId: KEEPER,
            messageCount: 0,
            state: "active",
          });
          const report = JSON.stringify({
            schemaVersion: 1,
            adapterId: "fixture.weather-capture",
            sourceId: "fixture.weather-mast",
            observedAt: new Date().toISOString(),
            rainIntensity: 9000,
          });
          const receipt = await world.interact(owner, "/v1/runtime/ingestion/requests", {
            targetSpaceIds: [owner.scope.spaceId],
            privacyClass: "operator_evidence",
            authorityMode: "trusted-external-observation",
            retention: "durable",
            refresh: "none",
            clientRequestKey: "showcase-rain",
            source: {
              mediaType: "text/plain",
              contentBase64: Buffer.from(report).toString("base64"),
            },
          });
          expect(receipt.status, JSON.stringify(receipt.body)).toBe(202);
          await expect
            .poll(async () => (await read(world, owner, "/v1/runtime/world-status", {})).feed)
            .toMatchObject([{ category: "weather", text: "It is raining." }]);
          return { pack: ready.pack, seed: ready.seed, clock, binding, reviews: installed.reviews };
        },
        alias,
      );
    const [first, again] = await Promise.all([state(false), state(true)]);
    expect(again).toEqual(first);
  }, 55_000);

  it("runs: a run with recorded steps", async () => {
    await withScenario("runs", async (world, owner, ready) => {
      expect(ready.scenario).toBe("runs");
      expect((await conversation(world, owner)).runs).toEqual({
        "runs-1": {
          status: "completed",
          steps: [
            "context_retrieval/succeeded/none",
            "model_attempt/succeeded/none",
            "world_command_proposal/failed/precondition_failed",
            "commit/succeeded/none",
          ],
        },
      });
    });
  }, 50_000);

  it("grants: an internal grant the owner revokes", async () => {
    await withScenario("grants", async (world, owner, ready) => {
      expect(ready.scenario).toBe("grants");
      const perception = async () =>
        (
          await read(world, owner, "/v1/runtime/activations/inspect", { actorId: KEEPER })
        ).grants.find((grant: { capability: string }) => grant.capability === "perception.list");
      expect(await perception()).toEqual({
        capability: "perception.list",
        effect: "read",
        callsPerTurn: 1,
        revoked: false,
      });
      expect((await conversation(world, owner)).runs["grants-1"].steps).toContain(
        "world_command_proposal/succeeded/none",
      );
      await read(world, owner, "/v1/runtime/activations/configure", {
        actorId: KEEPER,
        policy: { allowModel: true, modelBudget: 10, revokedCapabilities: ["perception.list"] },
      });
      expect((await perception()).revoked).toBe(true);
    });
  }, 50_000);

  it("research: a tool call that stays queued", async () => {
    await withScenario("research", async (world, owner, ready) => {
      expect(ready.scenario).toBe("research");
      const [activation] = (
        await read(world, owner, "/v1/runtime/activations/inspect", { actorId: KEEPER })
      ).activations;
      expect(activation).toMatchObject({ configurationId: "research-lookup", status: "pending" });
      const turn = { sessionId: activation.sessionId, messageId: activation.messageId };
      expect(await read(world, owner, "/v1/runtime/turns/status", turn)).toMatchObject({
        phase: "tool_waiting",
        toolCallId: expect.stringMatching(/^tool:/u),
      });
      const { runs } = await read(world, owner, "/v1/runtime/runs/search", {
        sessionId: turn.sessionId,
      });
      const [run] = (await read(world, owner, "/v1/runtime/runs/inspect", { runId: runs[0].runId }))
        .runs;
      expect(run.status).toBe("running");
      expect(run.steps.at(-1)).toMatchObject({
        kind: "tool_proposal",
        tool: expect.stringMatching(/^mcp:fixture:lookup:/u),
        toolEvidence: { status: "waiting" },
      });
    });
  }, 50_000);

  // Conversations, started twice with one seed: the same state both times.
  it("conversations: a deferred turn and a stale offer, the same every run", async () => {
    const state = () =>
      withScenario("conversations", async (world, owner, ready) => {
        expect(ready.scenario).toBe("conversations");
        const { activations } = await read(world, owner, "/v1/runtime/activations/inspect", {
          actorId: KEEPER,
        });
        const { sessionId, runs } = await conversation(world, owner);
        const transcript = await world.readConversation(owner, sessionId);
        if ("refused" in transcript) throw new Error(transcript.refused);
        return {
          activations: activations.map(
            (activation: Record<string, unknown>) =>
              `${activation.configurationId}/${activation.causalRoot}/${activation.status}/${activation.outcome}`,
          ),
          runs,
          messages: transcript.messages.map((message) => `${message.role}: ${message.text}`),
        };
      });
    const [first, again] = await Promise.all([state(), state()]);
    expect(first).toEqual({
      activations: ["conversations-threshold/conversations-wake-1/deferred/policy_denied"],
      runs: {
        "conversations-1": {
          status: "completed",
          steps: expect.arrayContaining(["world_command_proposal/failed/revision_conflict"]),
        },
      },
      messages: [
        "caretaker: fixture:stale-offer fixture.water-bowl water",
        expect.stringMatching(/^actor: /u),
      ],
    });
    expect(again).toEqual(first);
  }, 55_000);
});

const servers: Server[] = [];

async function serve(answer: (response: ServerResponse) => void): Promise<string> {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => answer(response));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const ndjson = (frames: readonly unknown[]) => (response: ServerResponse) => {
  response.writeHead(200, { "content-type": "application/x-ndjson" });
  response.end(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""));
};

function scenario(step: Partial<ScenarioStep>): Scenario {
  return {
    name: "probe",
    description: "probe",
    externalEffects: "consumed",
    steps: [
      {
        as: "owner",
        post: "/v1/runtime/talk",
        body: {},
        save: {},
        status: 200,
        ends: "receipt",
        poll: false,
        ...step,
      },
    ],
  };
}

const world = (origin: string) => ({
  origin,
  scope: { tenantId: "t", worldId: "w", timelineId: "l", spaceId: "s" },
  credentials: { owner: "owner-token", player: "player-token" },
});

// The runner against a plain HTTP server standing in for the runtime: a Talk step that ends
// waiting, and a step that neither outlasts its deadline nor a stop.
describe("the scenario runner", () => {
  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
    );
  });
  it("waits for the first approvals activation to settle before the next heartbeat", async () => {
    const pack = fileURLToPath(new URL("../../../worlds/fixture/reference/", import.meta.url));
    const approvals = await readScenario(pack, "approvals");
    const index = approvals.steps.findIndex(
      (step) => step.post === "/v1/runtime/activations/inspect",
    );
    const step = approvals.steps[index];
    assert.isDefined(step);
    expect(
      approvals.steps
        .slice(index + 1)
        .some((next) => next.post === "/v1/runtime/activations/configure"),
    ).toBe(true);
    const rows = [
      { configurationId: "other", status: "completed" },
      { configurationId: "approvals-unanswered", status: "pending" },
      { configurationId: "approvals-unanswered", status: "completed" },
    ];
    let requests = 0;
    const origin = await serve((response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ activations: [rows[requests++]] }));
    });
    await runScenario({ ...approvals, steps: [step] }, world(origin), new AbortController().signal);
    expect(requests).toBe(3);
  });

  it("accepts a Talk step that ends waiting: a stream with no receipt, even an empty one", async () => {
    const waiting = await serve(ndjson([{ type: "status", phase: "approval_waiting" }]));
    await runScenario(scenario({ ends: "waiting" }), world(waiting), new AbortController().signal);
    const empty = await serve(ndjson([]));
    await runScenario(scenario({ ends: "waiting" }), world(empty), new AbortController().signal);
    await expect(
      runScenario(scenario({}), world(waiting), new AbortController().signal),
    ).rejects.toThrow("the stream did not end with a receipt");
  });

  it("fails a step that ends waiting when the turn answered a receipt", async () => {
    const origin = await serve(ndjson([{ type: "receipt", receipt: {} }]));
    await expect(
      runScenario(scenario({ ends: "waiting" }), world(origin), new AbortController().signal),
    ).rejects.toThrow("the stream ended with a receipt, not waiting");
  });

  it("fails a step that never answers once its deadline passes", async () => {
    const origin = await serve(() => undefined);
    await expect(
      runScenario(scenario({}), world(origin), new AbortController().signal, 200),
    ).rejects.toThrow("no answer within 200 ms");
  });

  it("returns at once when stopped during a step that never answers", async () => {
    const origin = await serve(() => undefined);
    const stop = new AbortController();
    const running = runScenario(scenario({}), world(origin), stop.signal);
    setTimeout(() => stop.abort(), 50);
    await expect(running).resolves.toBeUndefined();
  });
});
