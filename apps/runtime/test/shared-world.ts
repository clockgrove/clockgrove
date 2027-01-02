import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "vitest";
import { expect } from "vitest";
import { sharedSource } from "../../../packages/simulator/examples/shared-world.js";
import { writePack } from "../../../packages/simulator/test/fixtures/winnability.js";
import { guestWorlds } from "./guest-shared-world.js";
export async function sharedWorld(station: boolean, onTestFinished: TestContext["onTestFinished"]) {
  const directory = await mkdtemp(join(tmpdir(), "shared-world-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await writePack(directory, await sharedSource(station));
  return (await guestWorlds(onTestFinished))(station ? "station" : "abbey", true, directory, {
    modelsOff: true,
  });
}

export async function market(station: boolean, onTestFinished: TestContext["onTestFinished"]) {
  const { call } = await sharedWorld(station, onTestFinished);
  const play = async (tool: string, args: Record<string, unknown>) => {
    const { error, value } = await call(tool, args);
    expect(error, value?.reason ?? tool).toBe(false);
    return value;
  };
  const { token, invitation } = await play("play_start", { name: "Ada", time: "play" });
  const act = async (action: object, who = token) => {
    const value = await play("play_act", { token: who, action });
    expect(value.outcome).toMatchObject({ status: "committed" });
    return value;
  };
  const goodsId = "beacon.hammer",
    purseId = "beacon.chair";
  return { play, act, token, invitation, goodsId, purseId };
}
