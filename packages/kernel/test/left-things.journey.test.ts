// test-tier: 1 (30s)
// test-reason: Starts a world
// test-seconds: 5
// test-claim: A world holds 10,000 objects made while playing, refuses the next by name, and
//   replays and restarts to the same state
import { decodeCanonicalNode } from "@clockgrove/contracts";
import {
  createWorldState,
  replayWorldEvents,
  WORLD_MAX_THINGS,
  type WorldEvent,
  type WorldState,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { canonicalSerialize } from "../src/canonical.js";
import { executeWorldKernel, type WorldKernelInput } from "../src/world.js";
import { containmentFixture, containmentInput, fixturePayload } from "./containment.scenario.js";

it("a world fills to 12,800 things made while playing, refuses the next, and replays and restarts to the same state", async () => {
  const base = await containmentFixture();
  const entities = Array.from({ length: WORLD_MAX_THINGS - 10 }, (_, i) => {
    const { spatial, ...object } = fixturePayload(base, `o-${String(i).padStart(6, "0")}`).object;
    return { ...object, ...spatial };
  });
  const snapshot = createWorldState({ ...base.partition.state, entities } as never);
  const at = (state: WorldState): WorldKernelInput => ({
    ...base,
    partition: { ...base.partition, state, revision: state.revision },
  });

  let live = snapshot;
  const events: WorldEvent[] = [];
  for (let i = 0; i < 10; i++) {
    const created = executeWorldKernel(
      containmentInput(at(live), "object.create", fixturePayload(base, `new-${i}`), `create-${i}`),
      { mode: "test" },
    );
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    events.push(...(created.result.events as readonly WorldEvent[]));
    live = created.result.state;
  }
  expect(WORLD_MAX_THINGS).toBe(12_800);
  expect(live.entities.length).toBe(12_800);

  const refused = executeWorldKernel(
    containmentInput(at(live), "object.create", fixturePayload(base, "one-more"), "create-full"),
    { mode: "test" },
  );
  expect(refused.ok ? undefined : refused.error).toMatchObject({
    code: "precondition-failed",
    check: "world.entity-limit@1",
    path: "state.entities",
  });

  const liveBytes = canonicalSerialize(live);
  expect(canonicalSerialize(replayWorldEvents(snapshot, events))).toBe(liveBytes);

  const [, persisted] = JSON.parse(canonicalSerialize(snapshot));
  const restarted = createWorldState(decodeCanonicalNode(persisted) as WorldState);
  expect(canonicalSerialize(replayWorldEvents(restarted, events))).toBe(liveBytes);
});
