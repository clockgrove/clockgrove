import type { TestContext } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { hammer as lamp } from "./living-play.js";
export async function startWait(ctx: TestContext, pilotInHallRelationships?: object) {
  const trips: { roundTrips: number; connections: number }[] = [];
  const start = await guestWorlds(ctx.onTestFinished);
  const { call, fixture, world } = await start("wait", true, undefined, {
    time: "play",
    modelsOff: true,
    perceive: true,
    ...(pilotInHallRelationships && { pilotInHallRelationships }),
    onRuntimeLog(line) {
      if (line.includes('"play_call"')) {
        const call = JSON.parse(line);
        if (call.tool === "play_act")
          trips.push({ roundTrips: call.roundTrips, connections: call.connections });
      }
    },
    decisionAndTideIntervalMs: 86400000n,
    dayLengthMs: 3020n * 60000n,
    ignoreFoodAndWater: true,
    stacks: { hammer: ["oil", 2] },
    policy: ({ entities }) => ({
      rousing: [{ event: "environment.phase-changed", text: "Night falls." }],
      livingOnly: true,
      actLengths: { light: 0, pickup: 0 },
      entities: entities.map((item) =>
        item.id === lamp ? { ...item, light: { flame: true, heat: true } } : item,
      ),
    }),
    behavior: {
      processes: [
        {
          id: "wick",
          firstAtMs: 60000n,
          periodMs: 60000n,
          principalId: "steward",
          command: {
            type: "amount.settle",
            payload: {
              schemaVersion: 1,
              kind: "oil",
              objectId: lamp,
              quantity: 1,
              change: "use",
              when: { burning: true },
            },
          },
        },
      ],
    },
  });
  return { call, fixture, world, trips };
}
