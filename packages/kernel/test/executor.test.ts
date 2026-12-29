// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 0.2
// test-claim: The kernel executor never throws on malformed input and runs its goldens and fuzz on
//   current payloads, and returns each event as its state was
//   folded from it, and outside production finds a state the handler changed itself
import { decodeOpaqueId, type SimTimeMs } from "@clockgrove/contracts";
import { worldEventRole } from "@clockgrove/domain";
import { describe, expect, it } from "vitest";
import {
  CheckRegistry,
  CommandRegistry,
  type DraftEvent,
  type ExecutorInput,
} from "../src/execute/registry.js";
import { createKernel, executeWorldKernel, REFUSAL_CODES } from "../src/index.js";
import { EventRegistry, ReducerRegistry } from "../src/reducers/registry.js";
import { executorEvidence } from "./executor.scenario.js";

describe("kernel executor over the world registry", () => {
  it("never throws for malformed input and exposes no exception text", () => {
    const trap = {
      get input(): never {
        throw new Error("secret /home/host/path");
      },
    };
    const inputs: unknown[] = [
      null,
      "text",
      Symbol("x"),
      trap,
      { input: { kind: "command", command: null } },
      {
        input: {
          kind: "command",
          command: { type: "world.advance", payload: { schemaVersion: 1n } },
        },
      },
    ];
    for (const input of inputs) {
      for (const options of [{ mode: "test" }, null]) {
        const outcome = executeWorldKernel(input as never, options as never);
        expect(outcome.ok).toBe(false);
        if (outcome.ok) continue;
        expect(Object.isFrozen(outcome.error)).toBe(true);
        expect(JSON.stringify(outcome.error)).not.toMatch(/secret|home/);
        expect((REFUSAL_CODES as readonly string[]).includes(outcome.error.code)).toBe(true);
      }
    }
  });

  // The Node half of the long-run differential: the fuzz throws on a refused valid command.
  it("runs the executor goldens and fuzz with current command payloads", async () => {
    expect((await executorEvidence()).fuzz.entries.length).toBeGreaterThan(0);
  });
});

// Perception's actor and target come from the vocabulary's declared roles; containment keeps the
// roles it had before they were declared: the contained object, and its container.
describe("world event roles", () => {
  it("names the contained object as actor and its container as target", () => {
    const attribution = { effectiveActorId: "fixture.keeper" };
    const put = {
      type: "containment.put",
      payload: { objectId: "fixture.apple", containerId: "fixture.basket" },
      attribution,
    };
    expect(worldEventRole(put, "actor")).toBe("fixture.apple");
    expect(worldEventRole(put, "target")).toBe("fixture.basket");
    const removed = { ...put, type: "containment.removed" };
    expect(worldEventRole(removed, "actor")).toBe("fixture.apple");
    expect(worldEventRole(removed, "target")).toBe("fixture.basket");
    const transferred = {
      type: "containment.transferred",
      payload: {
        objectId: "fixture.apple",
        fromContainerId: "fixture.basket",
        toContainerId: "fixture.crate",
      },
      attribution,
    };
    expect(worldEventRole(transferred, "actor")).toBe("fixture.apple");
    expect(worldEventRole(transferred, "target")).toBe("fixture.crate");
  });
});

interface Counted {
  readonly revision: bigint;
  count: number;
}
type Marked = DraftEvent & { readonly payload: { readonly marks: readonly number[] } };
type Input = ExecutorInput & { readonly partition: { readonly state: Counted } };

/** A kernel whose one command emits one mark, then does `afterwards`, run once from a count of 0. */
function marking(afterwards: (marks: number[], working: Counted) => void) {
  const commands = new CommandRegistry<Counted, Input, Marked, undefined>();
  const events = new EventRegistry();
  const reducers = new ReducerRegistry<Counted, Marked>();
  const fold = (state: Counted, event: Marked): Counted => ({
    revision: state.revision + 1n,
    count: state.count + event.payload.marks.length,
  });
  events.register({ type: "test.marked", version: 1, owner: "test" });
  reducers.register({ type: "test.marked", version: 1, reduce: fold });
  const delta = (from: Counted, to: Counted) => ({
    schemaVersion: 1 as const,
    partitionId: decodeOpaqueId("marks", "PartitionId"),
    fromRevision: from.revision,
    toRevision: to.revision,
    delta: to,
  });
  commands.register({
    type: "test.mark",
    version: 1,
    owner: "test",
    expectedRevision: "none",
    validatePayload: () => undefined,
    handler: ({ state, emit, workingState }) => {
      const marks = [1];
      emit({
        type: "test.marked",
        schemaVersion: 1,
        simulationTime: 0n as SimTimeMs,
        payload: { marks },
      });
      afterwards(marks, workingState());
      return { projectionDelta: delta(state, workingState()) };
    },
  });
  const created = createKernel<Counted, Input, Marked, undefined>({
    commands,
    events,
    reducers,
    preconditions: new CheckRegistry(),
    invariants: new CheckRegistry(),
    decodeInput: (input) => input.partition.state,
    revisionOf: (state) => state.revision,
    deriveDelta: delta,
  });
  if (!created.ok) throw new Error(created.error.code);
  const state: Counted = { revision: 0n, count: 0 };
  const run = (mode: "production" | "development" | "test") => {
    const input = {
      partition: { schemaVersion: 1, partitionId: "marks", revision: state.revision, state },
      input: {
        kind: "command",
        command: { commandId: "mark", type: "test.mark", payload: { schemaVersion: 1 } },
      },
      simulationTime: 0n,
      policies: { schemaVersion: 1, policyVersions: {}, policy: {} },
      pack: { schemaVersion: 1, packId: "test", packVersion: "1", pack: { contentHash: "test" } },
      randomState: {},
      ids: { seed: { commandId: "mark", eventIndex: 0, randomStream: "test" } },
    } as unknown as Input;
    return created.kernel.execute(input, { mode });
  };
  return { fold, state, run };
}

// Issue 1968: production folds an event once, as it is emitted, and replay folds the returned one.
it("returns the event its state was folded from, whatever the handler does to its data afterwards", () => {
  const { fold, state, run } = marking((marks) => marks.push(2));
  for (const mode of ["production", "test"] as const) {
    const outcome = run(mode);
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.error));
    expect(outcome.result.state).toEqual({ revision: 1n, count: 1 });
    expect(outcome.result.events.reduce(fold, state)).toEqual(outcome.result.state);
  }
});

it("refuses outside production a state the handler changed and declared itself", () => {
  const { run } = marking((_marks, working) => {
    working.count = 2;
  });
  for (const mode of ["development", "test"] as const)
    expect(run(mode)).toMatchObject({ ok: false, error: { code: "delta-mismatch" } });
});
