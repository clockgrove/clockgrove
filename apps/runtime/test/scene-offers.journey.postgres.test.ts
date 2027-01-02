// test-tier: 1
// test-seconds: 18
// test-claim: Amount forms follow visible stacks, hands, company and recipes. Omitted acts still receive the world's refusal.
// test-reason: Read the guest answers and direct attempts through a Worker with PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("fits amount forms to the things here and in hand", async ({ onTestFinished }) => {
  const { call } = await (await guestWorlds(onTestFinished))("amount-forms", true, undefined, {
    time: "play",
    policy: { steppedOutBody: "out" },
    stacks: { "axe-01": ["log", 10], hammer: ["board", 1] },
    recipes: [
      {
        id: "boards",
        name: "Boards",
        uses: [{ kind: "log", quantity: 2 }],
        makes: { kind: "board", quantity: 1 },
      },
    ],
  });
  const { token, may } = (await call("play_join")).value;
  // Trading in this pack gives ownership a use.
  expect(may.inputs).toContainEqual({ kind: "own-claim" });
  const objectId = "beacon.axe-01";
  const forms = async () => {
    const { value } = await call("play_look", { token });
    return value.may.inputs
      .map(({ kind }: { kind: string }) => kind)
      .filter((kind: string) => kind.startsWith("amount-"));
  };
  const act = async (action: object) => {
    const { value } = await call("play_act", { token, action });
    expect(value.outcome).toMatchObject({ status: "committed" });
  };
  expect(await forms()).toEqual(["amount-divide", "amount-single"]);
  await act({ kind: "go", exit: "north" });
  expect(await forms()).toEqual([]);
  await act({ kind: "go", exit: "south" });
  const out = (await call("play_leave", { token, stepOut: true })).value;
  expect(out.outcome.status).toBe("committed");
  expect(out.may.inputs).toContainEqual({ kind: "own-claim" });
  expect(out.may.inputs.filter(({ kind }: { kind: string }) => kind.startsWith("amount-"))).toEqual(
    [{ kind: "amount-divide" }, { kind: "amount-single" }],
  );
  expect(out.may.act).not.toContainEqual(expect.objectContaining({ kind: "own-claim" }));
  await act({ kind: "carry", act: "pickup", thingId: objectId });
  await call("play_join");
  expect(await forms()).toEqual(["amount-divide", "amount-single", "amount-give", "amount-make"]);
  await act({ kind: "amount-divide", objectId, quantity: 3 });
  expect(await forms()).toEqual([
    "amount-divide",
    "amount-join",
    "amount-single",
    "amount-give",
    "amount-make",
  ]);
});

it("keeps the refusal for a direct amount attempt", async ({ onTestFinished }) => {
  const { call } = await (await guestWorlds(onTestFinished))("absent-forms", true);
  const { token } = (await call("play_join")).value;
  const { value } = await call("play_act", {
    token,
    action: { kind: "amount-divide", objectId: "beacon.desk", quantity: 1 },
  });
  expect(value.outcome).toMatchObject({
    status: "refused",
    code: "no-amounts",
    reason: "Nothing here comes in amounts you can handle.",
  });
});
