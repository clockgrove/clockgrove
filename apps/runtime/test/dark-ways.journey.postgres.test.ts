// test-tier: 1
// test-seconds: 14
// test-claim: Dark menus and attempts do not identify hidden fastenings or unperceived ways.
// test-reason: Play through the guest menu and persisted command refusals in a private world.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

const policy = {
  livingOnly: true,
  fastenings: [
    {
      id: "beacon.blue-door",
      kind: "lock",
      on: { spaceId: "beacon.hall", exit: "north" },
      keyId: "beacon.hammer",
      withstands: 60,
    },
  ],
};

it("offers the same tries on dark ways and gives nothing away for guessed ones", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("dark", true, undefined, {
    time: "play",
    policy: ({ spaces }) => ({
      ...policy,
      spaces: spaces.map((room) =>
        room.id === "beacon.hall"
          ? {
              ...room,
              dark: true,
              exits: room.exits
                .map((exit) => ({ ...exit, lit: true }))
                .concat([{ name: "steps", to: "beacon.tower", lit: false }]),
            }
          : room,
      ),
    }),
  });
  const { token } = (await call("play_start")).value;
  const { value } = await call("play_look", { token });
  for (const target of ["north", "east"]) {
    expect(
      value.may.act.some(
        (act: { kind: string; exit: string }) => act.kind === "go" && act.exit === target,
      ),
    ).toBe(false);
    for (const kind of ["fasten", "unfasten", "force"])
      expect(value.may.act).not.toContainEqual({ kind, target });
  }
  expect(value.may.act).not.toContainEqual(expect.objectContaining({ target: "steps" }));
  expect(
    (await call("play_act", { token, action: { kind: "go", exit: "east" } })).value.outcome,
  ).toMatchObject({ status: "refused" });
  for (const target of ["steps", "invented"]) {
    const { value: tried } = await call("play_act", { token, action: { kind: "force", target } });
    expect(tried.outcome).toMatchObject({
      status: "refused",
      reason: "It is too dark to find that way.",
    });
  }
});
