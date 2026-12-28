// test-tier: 0
// test-seconds: 20
// test-claim: A refusal and a preview explain the perceived change that blocked the visitor since their look.
import { join } from "node:path";
import { expect, it } from "vitest";
import { decodeBrowserScope, WorldClient } from "../../../packages/client/src/index.js";
import { guestScope, guestWorlds } from "./guest-shared-world.js";

it("explains a newly blocked way until the next look", async ({ onTestFinished }) => {
  const { call, world } = await (await guestWorlds(onTestFinished))("refusal", true, undefined, {
    time: "play",
    policy: {
      fastenings: [
        {
          id: "door",
          kind: "latch",
          on: { spaceId: "beacon.hall", exit: "north" },
          withstands: 10,
          fastened: false,
        },
      ],
    },
  });
  const { token } = (await call("play_join", { name: "Ada" })).value;
  const bo = (await call("play_join", { name: "Bo" })).value.token;
  const scope = decodeBrowserScope(await guestScope(world.origin, token));
  const access = { scope, credential: async () => token };
  const client = new WorldClient(world.origin);
  const look = () => client.readVisitorLook(access.credential, scope, new AbortController().signal);
  const preview = () => client.previewVisitor(access, { kind: "move", exit: "north" });
  const cy = (await call("play_join", { name: "Cy" })).value.token;
  const away = { scope, credential: async () => cy };
  expect(await client.moveVisitor(away, "north")).toMatchObject({ status: "committed" });
  expect(await client.moveVisitor(away, "up")).toMatchObject({ status: "committed" });
  const far = () => client.previewVisitor(away, { kind: "move", exit: "north" });
  const before = await far();
  expect(before.status).toBe("refused");
  await look();
  expect(await preview()).toEqual({ status: "accepted" });
  for (const action of [
    { kind: "fasten", target: "north" },
    { kind: "carry", act: "pickup", thingId: "beacon.hammer" },
  ]) {
    expect((await call("play_act", { token: bo, action })).value.outcome).toMatchObject({
      status: "committed",
    });
  }
  expect(await far()).toEqual(before);
  const blocked = await preview();
  expect(blocked).toMatchObject({
    status: "refused",
    refusal: { code: "fastened", reason: expect.stringMatching(/\. Bo fastens the way north\.$/u) },
  });
  expect(await client.moveVisitor(access, "north")).toMatchObject(blocked);
  await look();
  expect(await preview()).toMatchObject({
    status: "refused",
    refusal: { code: "fastened", reason: expect.not.stringContaining("Bo") },
  });
  expect((await call("play_look", { token })).value.perceived).toContain("Bo takes Hammer.");
});

it("explains a private lantern burning out without crediting a player", async ({
  onTestFinished,
}) => {
  const { world, call } = await (await guestWorlds(onTestFinished))(
    "lantern",
    false,
    join(import.meta.dirname, "../../../packages/simulator/test/fixtures/expedition"),
  );
  const { token, invitation } = (await call("play_start")).value;
  const friend = (await call("play_join", { invitation })).value.token;
  const target = "cave.lantern";
  const act = async (token: string, action: object) =>
    (await call("play_act", { token, action })).value.outcome;
  expect(await act(token, { kind: "sleep", allowSkip: true })).toMatchObject({ allowSkip: true });
  expect(await act(token, { kind: "light", target })).toMatchObject({ status: "committed" });
  const scope = decodeBrowserScope(await guestScope(world.origin, token));
  const client = new WorldClient(world.origin);
  const action = { kind: "extinguish", target } as const;
  const preview = () =>
    client.previewVisitor({ scope, credential: async () => token }, { kind: "sense", action });
  expect(await preview()).toEqual({ status: "accepted" });
  for (let minute = 0; minute < 6; minute++)
    expect(await act(friend, { kind: "sleep", minutes: 1 })).toMatchObject({ status: "committed" });
  const blocked = await preview();
  expect(blocked).toMatchObject({
    status: "refused",
    refusal: { reason: expect.stringMatching(/\. The lantern goes out\.$/u) },
  });
  if (blocked.status === "refused")
    expect(await act(token, action)).toMatchObject({ status: "refused", ...blocked.refusal });
});
