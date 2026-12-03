import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { type WorldAccess, WorldClient } from "../../../packages/client/src/index.js";
import { runScenario, type Scenario, type ScenarioStep } from "../local/scenario.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const KEEPER = "fixture.keeper";

/**
 * Starts `pnpm dev:world --scenario <name>` as a client would, runs `use` with the owner's access
 * once the ready line arrives, and stops the world.
 */
async function withScenario<T>(
  scenario: string,
  use: (world: WorldClient, owner: WorldAccess, ready: Record<string, unknown>) => Promise<T>,
): Promise<T> {
  const temporary = await mkdtemp(path.join(tmpdir(), `dev-world-${scenario}-`));
  const child = spawn(
    process.execPath,
    ["scripts/dev-world.mjs", "--port", "0", "--seed", "scenario-tests", "--scenario", scenario],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TMPDIR: temporary } },
  );
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const exited = once(child, "exit");
  try {
    const line = await Promise.race([
      once(createInterface({ input: child.stdout }), "line").then(([first]) => first as string),
      exited.then(() => {
        throw new Error(`dev:world exited before it was ready\n${stderr}`);
      }),
    ]);
    const ready = JSON.parse(line);
    const owner = { credential: async () => ready.owner.credential, scope: ready.scope };
    return await use(new WorldClient(ready.origin), owner, ready);
  } finally {
    if (child.exitCode === null) child.kill("SIGTERM");
    const [code] = await exited;
    expect(code, stderr).toBe(0);
    await rm(temporary, { recursive: true, force: true });
  }
}

/** The answer's body, which must be a 200. */
async function read(world: WorldClient, access: WorldAccess, endpoint: string, body: object) {
  const nested = endpoint.startsWith("/v1/runtime/activations/");
  const answer = await world.interact(access, endpoint as `/v1/runtime/${string}`, body, nested);
  expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  return answer.body as any;
}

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

  it("approvals: an uncertain write to mark done and a pending one to approve or deny, at rest", async () => {
    await withScenario("approvals", async (world, owner, ready) => {
      expect(ready.scenario).toBe("approvals");
      const effects = async (route: string, body: object = {}) =>
        read(world, owner, `/v1/runtime/effects/${route}`, { commandId: `test-${route}`, ...body });
      // Each of the keeper's heartbeat turns: its activation's status, its phase, attempt, run count and every run's steps.
      const turns = async () => {
        const { activations } = await read(world, owner, "/v1/runtime/activations/inspect", {
          actorId: KEEPER,
        });
        const entries = await Promise.all(
          activations.map(async (activation: Record<string, string>) => {
            const turn = { sessionId: activation.sessionId, messageId: activation.messageId };
            const status = await read(world, owner, "/v1/runtime/turns/status", turn);
            const { runs } = await read(world, owner, "/v1/runtime/runs/search", {
              sessionId: turn.sessionId,
            });
            const steps = await Promise.all(
              runs.map(async ({ runId }: { runId: string }) =>
                (await read(world, owner, "/v1/runtime/runs/inspect", { runId })).runs
                  .find((run: { runId: string }) => run.runId === runId)
                  .steps.map(
                    (step: { kind: string; status: string; outcomeCode: string | null }) =>
                      `${step.kind}/${step.status}/${step.outcomeCode ?? "none"}`,
                  ),
              ),
            );
            return [
              activation.configurationId,
              {
                activation: activation.status,
                phase: status.phase,
                attempt: status.attempt,
                runs: runs.length,
                steps: steps.flat(),
              },
            ];
          }),
        );
        return Object.fromEntries(entries);
      };
      const state = async () => ({
        approvals: (await effects("approvals")).approvals.map(
          (entry: { approval: { state: string }; arguments: unknown }) => [
            entry.approval.state,
            entry.arguments,
          ],
        ),
        uncertain: (await effects("uncertain")).uncertain.map(
          (entry: { outcomeCode: string }) => entry.outcomeCode,
        ),
        turns: await turns(),
      });
      // Polls until `done` holds of the state; the world finishes a decided call on its own.
      const until = async (done: (state: any) => boolean) => {
        for (const deadline = Date.now() + 20_000; Date.now() < deadline; await sleep(250)) {
          const now = await state();
          if (done(now)) return now;
        }
        throw new Error(`not reached: ${JSON.stringify(await state())}`);
      };

      // The world is at rest after the ready line: read twice, it holds the same state, with no
      // new attempt or run of a waiting turn.
      const first = await state();
      await sleep(2_500);
      expect(await state()).toEqual(first);
      expect(first).toMatchObject({
        approvals: [["pending", { query: "cedar" }]],
        uncertain: ["tool_uncertain"],
        turns: {
          "approvals-unanswered": { phase: "completed" },
          "approvals-cedar": { phase: "approval_waiting", attempt: 1, runs: 1 },
        },
      });
      expect(first.turns["approvals-unanswered"].steps).toContain(
        "tool_execution/failed/tool_uncertain",
      );
      const [pending] = (await effects("approvals")).approvals;
      expect(pending.capability).toMatch(/^mcp:fixture:lookup:2025-11-25:[0-9a-f]{64}$/u);

      // Approve: the call runs and its turn answers. Mark done: the uncertain write is resolved.
      expect(
        await effects("decide", { approvalId: pending.approval.approvalId, decision: "approved" }),
      ).toMatchObject({ state: "approved", decidedBy: "principal-runtime" });
      const [uncertain] = (await effects("uncertain")).uncertain;
      expect(
        await effects("resolve", {
          effectId: uncertain.effectId,
          attemptId: uncertain.attemptId,
          disposition: "done",
        }),
      ).toMatchObject({ disposition: "done", resolvedBy: "principal-runtime" });
      const approved = await until(
        (now) => now.turns["approvals-cedar"].phase === "completed" && now.approvals.length === 0,
      );
      expect(approved.uncertain).toEqual([]);
      expect(approved.turns["approvals-cedar"].steps).toContain("tool_execution/succeeded/ok");

      // Deny: the keeper's next due call, configured through the protocol as a client would. One
      // actor's wakes coalesce while one is pending, so the approved one settles first.
      await until((now) =>
        Object.values(now.turns).every((turn: any) => turn.activation === "completed"),
      );
      const { sessionId } = await read(world, owner, "/v1/runtime/conversations/create", {
        actorId: KEEPER,
      });
      await read(world, owner, "/v1/runtime/activations/configure", {
        actorId: KEEPER,
        configuration: {
          id: "approvals-birch",
          sessionId,
          kind: "heartbeat",
          nextWakeAt: 1,
          intervalMs: null,
          input: `fixture:use ${pending.capability} {"query":"birch"}`,
          priority: 1,
          enabled: true,
          compiledRoutine: "escalate",
        },
        policy: { allowModel: true, modelBudget: 10 },
      });
      const birch = (await until((now) => now.approvals.length === 1)).approvals;
      expect(birch).toEqual([["pending", { query: "birch" }]]);
      const [waiting] = (await effects("approvals")).approvals;
      expect(
        await effects("decide", { approvalId: waiting.approval.approvalId, decision: "denied" }),
      ).toMatchObject({ state: "denied", decidedBy: "principal-runtime" });
      const denied = await until((now) => now.turns["approvals-birch"]?.phase === "completed");
      expect(denied).toMatchObject({ approvals: [], uncertain: [] });
      expect(denied.turns["approvals-birch"].steps).toContain(
        "tool_execution/failed/approval_denied",
      );
    });
  }, 55_000);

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
