import { expect, type TestContext } from "vitest";
import { guestWorlds, journalOf, type startWorld } from "./guest-shared-world.js";
export const hall = "beacon.hall",
  gallery = "beacon.gallery",
  hammer = "beacon.hammer",
  desk = "beacon.desk",
  keeper = "beacon.master";
export function facts(subject: string, values: Record<string, unknown>) {
  return Object.entries(values).map(([fact, value]) => ({ subject, fact, value }));
}
export async function journey(
  { onTestFinished }: TestContext,
  options: Parameters<typeof startWorld>[4],
) {
  const start = await guestWorlds(onTestFinished);
  const world = await start("living", true, undefined, {
    time: "play",
    steadyWeather: true,
    modelsOff: true,
    decisionAndTideIntervalMs: 60000n,
    ...options,
  });
  const run = async (name: string, args: object) => {
    const result = await world.call(name, { ...args });
    expect(result.error, result.text).toBe(false);
    return result.value;
  };
  const ada = await run("play_join", { name: "Ada" });
  const see = (name = "play_look", token = ada.token) => run(name, { token });
  const act = async (action: object, code?: string, token = ada.token) => {
    const result = await run("play_act", { action, token });
    expect(result.outcome, JSON.stringify(action)).toMatchObject(
      code ? { status: "refused", code } : { status: "committed" },
    );
    return result.look;
  };
  return { ...journalOf(world), ada, see, act, run };
}
