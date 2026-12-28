// test-tier: 0
// test-seconds: 10
// test-claim: A refusal and a preview explain the perceived change that blocked the visitor since their look.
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
