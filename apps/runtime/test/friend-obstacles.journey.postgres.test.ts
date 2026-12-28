// test-tier: 1
// test-seconds: 20
// test-claim: Explains refusals with witnessed changes to things, containers and exits
// test-reason: The served guest tools resolve each witness against PostgreSQL history.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("Explains refusals with witnessed changes to things, containers and exits", {
  timeout: 60000,
}, async ({ onTestFinished }) => {
  const hammer = "beacon.hammer",
    chest = "beacon.chest";
  const { call } = await (await guestWorlds(onTestFinished))("obstacles", true, undefined, {
    time: "play",

    policy: {
      carrying: true,
      fastenings: [
        { id: "catch", kind: "latch", on: { entityId: chest }, withstands: 10, fastened: false },
      ],
    },
    facts: [
      { subject: "beacon.chair", fact: "mass", value: 24900 },
      { subject: "beacon.chair", fact: "material", value: "oak" },
      { subject: "beacon.chair", fact: "size", value: "armful" },
    ],
  });
  const join = async () => (await call("shared_join")).value;
  const a = await join(),
    b = await join();
  const name = (p: typeof a) => "Guest " + p.personaId.slice(14, 20);
  const who = name(a);
  const act = async (action: object, p = a) => {
    const out = (await call("play_act", { token: p.token, action })).value.outcome;
    expect(out, JSON.stringify([action, out?.reason])).toMatchObject({ status: "committed" });
  };
  const refused = async (action: object, text: string) => {
    const out = (await call("play_act", { token: b.token, action })).value.outcome;
    expect(out).toMatchObject({
      status: "refused",
      reason: expect.stringContaining(who + " " + text),
    });
  };
  const objectId = "beacon.chair",
    axe = "beacon.axe-01";
  const take = { kind: "carry", act: "pickup", thingId: hammer };
  const strike = { kind: "use", use: "strike", toolId: hammer, targetId: "beacon.glass" };
  const warning = (await call("play_act", { token: a.token, action: strike })).value.outcome;
  expect(warning.code).toBe("confirmation-required");
  await act({ ...strike, confirm: warning.confirm });
  await refused(strike, "strikes Glass with Hammer. It breaks.");
  await act(take);
  await refused(take, "takes Hammer.");
  await act({ kind: "put", objectId: hammer, containerId: chest });
  await refused(take, "puts Hammer in Chest.");
  await act({ kind: "carry", act: "pickup", thingId: axe }, b);
  const put = { kind: "put", objectId: axe, containerId: chest };
  await act({ kind: "fasten", target: chest });
  await refused(put, "fastens Chest.");
  await act({ kind: "unfasten", target: chest });
  await act({ kind: "bar", objectId, targetId: chest });
  await refused(put, "bars Chest with Chair.");
  await act({ kind: "carry", act: "pickup", thingId: objectId });
  await act({ kind: "brace", objectId, exit: "north" });
  await refused({ kind: "go", exit: "north" }, "braces the way north with Chair.");
});
