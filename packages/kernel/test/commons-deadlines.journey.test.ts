// test-tier: 1
// test-reason: Starts an environment world for replay.
// test-seconds: 1
// test-claim: A sleeping world handles a delivery before a tied vote, closes both votes once and replays the decisions.
import type { SimTimeMs, WorldPersonaId } from "@clockgrove/contracts";
import {
  applyCommonsFact,
  createWorldState,
  offerDelivery,
  replayWorldEvents,
} from "@clockgrove/domain";
import { expect, it } from "vitest";
import { LiveWorld } from "../src/index.js";
import { environmentWorld, GOLDEN_SPEC, runChain } from "./environment.scenario.js";

it("closes votes in deadline order while the world sleeps", async () => {
  const world = await environmentWorld(GOLDEN_SPEC);
  const ballot = {
    action: "propose",
    at: "0",
    personaId: "ada",
    electorate: ["ada", "bo", "cy"],
    cooldownMs: 5000,
  } as const;
  const course = applyCommonsFact(undefined, {
    ...ballot,
    proposalId: "proposal-1",
    settingId: "course",
    optionId: "east",
    closesAt: "1500",
    needed: 2,
  });
  const commons = applyCommonsFact(course, {
    ...ballot,
    proposalId: "proposal-2",
    settingId: "speed",
    optionId: "slow",
    closesAt: "500",
    needed: 1,
  });
  const debtor = { kind: "persona", personaId: "ada" as WorldPersonaId } as const;
  const deliveries = offerDelivery(
    [],
    {
      deliveryId: "water",
      debtor,
      creditor: { kind: "persona", personaId: "bo" as WorldPersonaId },
      give: { kind: "water", quantity: 1 },
      deadline: 500n as SimTimeMs,
    },
    debtor,
    world.state.simulationTime,
  )!;
  const state = createWorldState({ ...world.state, commons, deliveries });
  const run = runChain({ ...world, state }, "sleep", 2000n);
  expect(
    run.events.filter((event) => event.simulationTime === 500n).map((event) => event.type),
  ).toEqual(["delivery.due", "time.advanced"]);
  const clocks = run.events.filter((event) => event.type === "time.advanced");
  expect(clocks.map((event) => event.simulationTime)).toEqual([500n, 1500n]);
  const live = LiveWorld.from(state);
  for (const event of run.events) {
    live.replay(event);
    if (event === clocks[0])
      expect(live.state.commons).toMatchObject({
        proposals: [{ proposalId: "proposal-1" }],
        settings: [{ settingId: "speed", optionId: "slow" }],
      });
  }
  expect(live.state).toEqual(run.world.state);
  expect(run.world.state.commons).toMatchObject({
    proposals: [],
    settings: [{ settingId: "speed", optionId: "slow" }],
    cooldowns: [
      { settingId: "course", until: "6500" },
      { settingId: "speed", until: "5500" },
    ],
  });
  expect(replayWorldEvents(state, run.events)).toEqual(run.world.state);
});
