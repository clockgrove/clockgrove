// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A ruling on a player's own words counts after a friend's unrelated act, a confirmed
//   blow included. An act that changes the options has the referee asked again, at most three times,
//   and the same command sent again asks no one.
import { expect, it } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
import { adminSql } from "./admin-sql.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";

const hammer = "beacon.hammer";
const axe = "beacon.axe-01";
const notch = "Notch the desk.";
const smash = "Smash the glass with the hammer.";
const work = "Do something useful with the tools.";
const dither = "Turn the desk to gold.";
const during = (what: string) => `https://friend.test/${what}`;
const mark = (grade: number) => ({ kind: "mark", grade, toolId: hammer, targetId: "beacon.desk" });

it("asks again only when a friend changes what the player can do", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const friend: Record<string, () => Promise<unknown>> = {};
  const start = await guestWorlds(onTestFinished);
  const { call, fixture, world } = await start("meanwhile", true, undefined, {
    steadyWeather: true,
    decisionAndTideIntervalMs: 3_600_000n,
    outbound: async (request) => {
      await friend[new URL(request.url).pathname.slice(1)]!();
      return new Response("done");
    },
    refereeScript: {
      [notch]: { kind: "act", act: mark(1), during: during("fiddle") },
      [smash]: {
        kind: "act",
        act: { kind: "destroy", toolId: hammer, targetId: "beacon.glass" },
        during: during("fiddle"),
      },
      [work]: [
        { kind: "act", act: mark(2), during: during("take") },
        { kind: "act", act: { kind: "pickup", objectId: axe } },
      ],
      [dither]: { kind: "none", during: during("move") },
    },
  });
  const play = async (tool: string, args: Record<string, unknown>) => {
    const { error, text, value } = await call(tool, args);
    expect(error, text).toBe(false);
    return value;
  };
  const town = await play("play_join", {});
  const mine = await play("play_start", { token: town.token, key: "ours", name: "Ada" });
  const { token } = mine;
  const ben = (await play("play_join", { name: "Ben", invitation: mine.invitation })).token;
  const act = async (action: object) => {
    const { outcome } = await play("play_act", { token: ben, action });
    expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: "committed" });
  };
  const carry = (kind: string, thingId = axe) => act({ kind: "carry", act: kind, thingId });
  const go = (exit: string) => act({ kind: "go", exit });
  let here = false;
  friend.fiddle = async () => {
    await carry("drop");
    await carry("pickup");
  };
  friend.take = async () => {
    await carry("drop");
    await carry("pickup", hammer);
  };
  friend.move = () => {
    here = !here;
    return go(here ? "south" : "north");
  };
  const asks = async () =>
    Number(
      await adminSql(
        fixture!.environment,
        "SELECT count(*) FROM clockgrove.command_receipts WHERE referee_answer IS NOT NULL",
      ),
    );
  const say = async (words: string, more = {}) =>
    (await play("play_act", { token, words, ...more })).outcome;

  await carry("pickup");
  await go("north");
  const noted = await say(notch);
  expect(noted, JSON.stringify(noted)).toMatchObject({ status: "committed", ruling: { mark: 1 } });
  expect(await asks()).toBe(1);

  const warned = await say(smash);
  expect(warned).toMatchObject({ code: "confirmation-required", confirm: expect.any(String) });
  await friend.fiddle();
  expect(await say(smash, { confirm: warned.confirm })).toMatchObject({
    status: "committed",
    ruling: { reason: "The tool broke the target." },
  });
  expect(await asks()).toBe(2);

  await go("south");
  expect(await say(work)).toMatchObject({
    status: "committed",
    ruling: { act: { kind: "pickup", objectId: axe } },
  });
  expect(await asks()).toBe(4);

  await carry("drop", hammer);
  await go("north");
  const scope = await guestScope(world.origin, token);
  const post = poster(world.origin);
  const context = await post(
    "/v1/runtime/visitors/state",
    { remember: false, version: 1, ...scope },
    token,
  );
  const { body } = visitorRequest(
    scope as never,
    ((await context.json()) as { command: unknown }).command,
    {
      kind: "referee",
      action: dither,
    },
  );
  for (const _ of ["first", "repeated"]) {
    const answer = (await (await post("/v1/runtime/commands", body, token)).json()) as never;
    expect(JSON.stringify(answer)).toContain("scene-changed");
    expect(await asks()).toBe(7);
  }
});
