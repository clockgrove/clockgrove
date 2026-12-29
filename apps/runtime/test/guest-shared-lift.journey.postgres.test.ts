// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6
// test-claim: In a town, guests ask, agree and lift what takes two, and carry it through an exit; those
//   in the room it is lifted in, left from and carried into each perceive one act by both who did it,
//   and nobody perceives one of them walk alone
import { expect, it } from "vitest";
import { guestScope, guestWorlds, journalOf } from "./guest-shared-world.js";

const chest = "beacon.chest";
const PHOTO = "0b1f3c52-6a4e-4f0e-9d0a-5f4c1f6f2a11";

it("shows a town one lift by both who do it, from either room", { timeout: 120_000 }, async ({
  onTestFinished,
}) => {
  const world = await (await guestWorlds(onTestFinished))("lift", true, undefined, {
    policy: (policy) => ({
      carrying: true,
      bringing: {
        level: "words",
        photograph: { becomes: "a print", needsLight: false, perVisitor: 3, worldTotal: 9 },
      },
      mobility: {
        ...policy.mobility!,
        archetypes: policy.mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
        ),
      },
    }),
    facts: [
      { subject: chest, fact: "mass", value: 20_000, secret: true },
      { subject: chest, fact: "people", value: 2 },
      { subject: chest, fact: "size", value: "two-person" },
      { subject: "beacon.hammer", fact: "mass", value: 1800, secret: true },
    ],
  });
  const join = async () => (await world.call("shared_join")).value;
  const [ada, bo, cy, di] = [await join(), await join(), await join(), await join()];
  const name = ({ personaId }: { personaId: string }) =>
    `Guest ${personaId.slice("persona-guest-".length, "persona-guest-".length + 6)}`;
  const commons = async (who: { token: string }, kind: string, args = {}) =>
    (await world.call("shared_commons", { token: who.token, kind, ...args })).value;
  const go = async (who: { token: string }, exit: string) =>
    (await world.call("shared_go", { token: who.token, exit })).value;
  /** What someone has perceived since they last looked. */
  const perceived = async (who: { token: string }): Promise<string[]> =>
    (await world.call("shared_look", { token: who.token })).value.perceived ?? [];

  const play = async (action: object) =>
    (await world.call("play_act", { token: ada.token, action })).value.outcome;
  const hammer = "beacon.hammer";
  const inside = { objectId: hammer, containerId: chest };
  expect(await play({ kind: "carry", act: "pickup", thingId: chest })).toMatchObject({
    status: "refused",
    code: "too-much",
    reason: expect.stringContaining("It is heavy."),
  });
  expect(await play({ kind: "carry", act: "pickup", thingId: hammer })).toMatchObject({
    status: "committed",
  });
  expect(await play({ kind: "put", ...inside })).toMatchObject({ status: "committed" });
  expect(await play({ kind: "take-out", ...inside })).toMatchObject({
    status: "committed",
    examined: { text: "It has some weight to it." },
  });
  expect(await play({ kind: "carry", act: "drop", thingId: hammer })).toMatchObject({
    status: "committed",
  });
  expect((await perceived(cy)).join(" ")).not.toMatch(/some weight|It is heavy/);
  await go(di, "north");
  for (const who of [ada, bo, cy, di]) await perceived(who);

  const asked = await commons(ada, "lift", { objectId: chest, personId: bo.personaId });
  expect(asked.outcome).toMatchObject({ status: "committed" });
  expect(asked.outcome.examined).toBeUndefined();
  const look = (await world.call("shared_look", { token: bo.token })).value;
  expect(look.lifts).toMatchObject([{ state: "asked", people: 2 }]);
  expect(await perceived(cy)).toEqual([`${name(ada)} asks ${name(bo)} to help lift Chest.`]);

  const lifted = await commons(bo, "accept", {
    personId: ada.personaId,
    help: "lift",
    objectId: chest,
  });
  expect(lifted.outcome).toMatchObject({ status: "committed" });
  expect(lifted.outcome.examined).toMatchObject({ text: "It is heavy." });
  expect(await perceived(ada)).toContain(`You and ${name(bo)} lift Chest together. It is heavy.`);
  const both = `${name(ada)} and ${name(bo)}`;
  expect(await perceived(cy)).toEqual([
    `${name(bo)} agrees to help ${name(ada)} lift Chest.`,
    `${both} lift Chest together.`,
  ]);

  expect((await go(ada, "north")).outcome).toMatchObject({
    status: "committed",
    placeId: "beacon.gallery",
  });
  expect(await perceived(cy)).toEqual([
    "You hear heavy footsteps.",
    `${both} carry Chest out together, by the way north.`,
  ]);
  expect(await perceived(di)).toEqual([
    "You hear heavy footsteps.",
    `${both} carry Chest in together.`,
  ]);
  expect(await perceived(bo)).toContain(`You and ${name(ada)} carry Chest through the way north.`);

  // Whoever was led in is in that room for all else: Bo reads there what a photo shows.
  const { tenantId, worldId } = await guestScope(world.world.origin, bo.token);
  const { read, replays } = journalOf(world);
  const [guest] = await read(
    "SELECT DISTINCT principal_id FROM clockgrove.events WHERE attribution->>'personaId'=$1",
    [bo.personaId],
  );
  await read(
    `INSERT INTO clockgrove.media_desk_items(tenant_id,world_id,principal_id,item_id,kind,state,words)
       VALUES ($1,$2,$3,$4,'photo','words','A pier in the rain.')`,
    [tenantId, worldId, guest!.principal_id, PHOTO],
    guest!.principal_id,
  );
  await commons(bo, "let-go");
  await world.call("shared_bring", { token: bo.token, item: PHOTO });
  const [brought] = await read(
    "SELECT payload->>'objectId' AS id FROM clockgrove.events WHERE event_type='visitor.brought'",
  );
  const played = await world.call("shared_play", { token: bo.token, target: brought!.id });
  expect(played.value.media.words).toBe("A pier in the rain.");
  await replays();
});

it("lets a guest answer an unseen lift request without naming the load", async ({
  onTestFinished,
}) => {
  const world = await (await guestWorlds(onTestFinished))("unseen", true, undefined, {
    policy: (policy) => ({
      carrying: true,
      spaces: policy.spaces.map((room) => ({ ...room, dark: true })),
      mobility: {
        ...policy.mobility!,
        archetypes: policy.mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
        ),
      },
    }),
    facts: [
      { subject: chest, fact: "mass", value: 20000, secret: true },
      { subject: chest, fact: "people", value: 2 },
      { subject: chest, fact: "size", value: "two-person" },
    ],
  });
  const join = async () => (await world.call("shared_join")).value;
  const ada = await join(),
    bo = await join();
  const look = async () => (await world.call("shared_look", { token: bo.token })).value;
  await look();
  for (const kind of ["decline", "accept"]) {
    const ask = await world.call("shared_commons", {
      token: ada.token,
      kind: "lift",
      objectId: chest,
      personId: bo.personaId,
    });
    expect(ask.value.outcome).toMatchObject({ status: "committed" });
    const view = await look();
    expect(view.perceived).toContain(
      "Someone asks you to help lift something. You can accept or decline.",
    );
    expect(view.lifts).toMatchObject([
      { state: "asked", name: "something", bearers: [{ name: "Someone" }] },
    ]);
    expect(JSON.stringify(view.lifts)).not.toMatch(/chest/i);
    const [request] = view.lifts;
    const reply = await world.call("shared_commons", {
      token: bo.token,
      kind,
      help: "lift",
      objectId: request.objectId,
      personId: request.bearers[0].id,
    });
    expect(reply.value.outcome).toMatchObject({ status: "committed" });
    if (kind === "accept")
      expect(reply.value.outcome.examined).toMatchObject({
        targetId: request.objectId,
        name: "something",
        text: "It is heavy.",
      });
    else expect(reply.value.outcome.examined).toBeUndefined();
  }
});
