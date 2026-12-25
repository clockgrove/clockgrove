// test-tier: 2
// test-seconds: 35.6
// test-claim: Resolves an uncertain write and approves and denies pending calls through the local
//   world's public protocol.
// test-reason: Nightly developer tooling journey with a disposable world.

import { setTimeout as sleep } from "node:timers/promises";
import { expect, it } from "vitest";
import { KEEPER, read, withScenario } from "./dev-world-scenario-fixture.js";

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
          // An activation is listed before its turn is accepted; only that answer may stand in for a status.
          const answer = await world.interact(owner, "/v1/runtime/turns/status", turn, false);
          const accepted = answer.status !== 404;
          if (accepted) expect(answer.status, JSON.stringify(answer.body)).toBe(200);
          else expect(answer.body).toEqual({ error: "turn_not_found" });
          const status = accepted ? (answer.body as any) : { phase: "not_accepted", attempt: 0 };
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
