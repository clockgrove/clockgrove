import type { TestContext } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { hammer as lamp } from "./living-play.js";
export async function startWait(
  ctx: TestContext,
  pilotInHallRelationships?: object,
  /** What its things are made of; the world then looks at wet, heat and fire every minute. */
  materials?: readonly { subject: string; fact: "material"; value: string }[],
  race?: { build(work: string): Promise<string>; log(line: string): void },
) {
  const trips: { roundTrips: number; connections: number }[] = [];
  const passes: string[] = [];
  const start = await guestWorlds(ctx.onTestFinished, race?.build);
  const { call, fixture, world } = await start("wait", true, undefined, {
    time: "play",
    modelsOff: true,
    perceive: true,
    ...(pilotInHallRelationships && { pilotInHallRelationships }),
    onRuntimeLog(line) {
      race?.log(line);
      if (line.includes("perception_pass_succeeded")) passes.push(line);
      if (line.includes('"play_call"')) {
        const call = JSON.parse(line);
        if (call.tool === "play_act")
          trips.push({ roundTrips: call.roundTrips, connections: call.connections });
      }
    },
    decisionAndTideIntervalMs: materials ? 60000n : 86400000n,
    ...(materials && { facts: materials, steadyWeather: true, noRoutines: true }),
    dayLengthMs: 3020n * 60000n,
    ignoreFoodAndWater: true,
    stacks: { hammer: ["oil", 2] },
    policy: ({ entities }) => ({
      rousing: [{ event: "environment.phase-changed", text: "Night falls." }],
      livingOnly: true,
      ...(materials && { playerNeeds: {} }),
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
  return { call, fixture, world, trips, passes };
}
