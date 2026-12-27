// test-tier: 1
// test-seconds: 24
// test-claim: Only the starter can confirm restoration, with support checks, game help and witness history.
// test-reason: Exercises MCP, kept-world authority, the command transaction and PostgreSQL journal replay.
import { expect, it } from "vitest";
import { guestWorlds, poster } from "./guest-shared-world.js";

const hammer = "beacon.hammer",
  chair = "beacon.chair",
  desk = "beacon.desk";
const facts = [
  { subject: "beacon.axe-01", fact: "heat", value: "burning" },
  { subject: "beacon.axe-01", fact: "material", value: "paper" },
  { subject: chair, fact: "mass", value: 6000 },
  { subject: chair, fact: "material", value: "oak" },
  { subject: desk, fact: "mass", value: 5000 },
  { subject: desk, fact: "material", value: "wood" },
  { subject: hammer, fact: "mass", value: 3000 },
  { subject: hammer, fact: "material", value: "iron" },
];
const game = {
  id: "repair",
  name: "Repair",
  about: "Save the lighthouse.",
  players: { min: 1, max: 2 },
  start: { on: "world" },
  restoreCountsAsHelp: true,
  endings: [
    {
      id: "dark",
      name: "Dark",
      how: "Time runs out.",
      says: "It is dark.",
      when: { is: "elapsed", ms: 3600000000 },
      result: "neither",
    },
  ],
};
it("returns a broken support and then its fallen part, with a witnessed record", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const { call, world } = await start("restore", true, undefined, {
    time: "play",
    facts,
    steadyWeather: true,
    decisionAndTideIntervalMs: 30000n,
    elementClasses: [{ material: "paper", class: "tinder", status: "confirmed" }],
    policy: {
      livingOnly: true,
      games: [game],
      game: {
        fire: true,
        visitors: { maximum: 3 },
        structure: [
          { id: chair, part: "post", bears: 30000 },
          { id: desk, part: "panel", restsOn: [chair], bears: 0 },
        ],
      },
    },
  });
  const ask = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await call(name, args);
    expect(result.error, JSON.stringify(result.value.error)).toBe(false);
    return result.value;
  };
  const town = await ask("play_join");
  const {
    token,
    invitation,
    world: scope,
  } = await ask("play_start", {
    token: town.token,
    key: "own",
    entry: "invited",
    time: "play",
  });
  const friend = await ask("play_join", { invitation });
  const play = async (action: object, by = token) => await ask("play_act", { token: by, action });
  const act = async (action: object) => {
    const result = await play(action);
    expect(result.outcome).toMatchObject({ status: "committed" });
    return result.look;
  };
  const restore = (targetId: string) => ({ kind: "restore", targetId });
  expect((await play(restore(chair), town.token)).outcome.code).toBe("policy-denied");
  await act({ kind: "carry", act: "pickup", thingId: hammer });
  const hit = { kind: "hit", toolId: hammer, targetId: chair };
  await act(hit);
  const warning = (await play(hit)).outcome;
  expect(warning.code).toBe("confirmation-required");
  const broken = await act({ ...hit, confirm: warning.confirm });
  expect(broken.things.map((t: { id: string }) => t.id)).not.toContain(chair);
  expect((await play(restore(chair), friend.token)).outcome.code).toBe("policy-denied");
  expect((await play(restore(desk))).outcome).toMatchObject({
    code: "missing-support",
    reason: expect.stringContaining("Check Chair."),
  });
  expect((await ask("play_look", { token })).may.act).toContainEqual({ kind: "restore" });
  expect((await ask("play_look", { token: friend.token })).may.act).not.toContainEqual({
    kind: "restore",
  });
  const preview = (await play(restore(chair))).outcome;
  expect(preview).toMatchObject({
    code: "confirmation-required",
    reason: expect.stringContaining("Remaining pieces"),
  });
  expect(preview.reason).toContain("counts as help");
  expect((await play({ ...restore(chair), confirm: warning.confirm })).outcome.code).toBe(
    "invalid-input",
  );
  const back = await act({ ...restore(chair), confirm: preview.confirm });
  const ids = back.things.map((t: { id: string }) => t.id);
  expect(ids).toContain(chair);
  expect(ids).not.toContain(chair + ".piece-1");
  expect((await ask("play_games", { token })).playing[0].players[0].assisted).toBe(true);
  const seen = await ask("play_look", { token: friend.token });
  const restored = seen.items.find(
    (item: { text?: string }) => item.text === "Chair was restored.",
  );
  expect(restored).toBeDefined();
  expect(
    (await ask("play_why", { token: friend.token, eventIds: restored.eventIds })).events,
  ).toMatchObject([{ text: "Chair was restored.", why: { modality: "sight" } }]);
  const why = await ask("play_why", { token: friend.token, thing: chair });
  expect(why.entries).toContainEqual(
    expect.objectContaining({ text: expect.stringContaining("was restored") }),
  );
  const stand = (await play(restore(desk))).outcome;
  expect(stand.reason).toContain("stand again");
  await act({ ...restore(desk), confirm: stand.confirm });
  expect((await play(restore(desk))).outcome.code).toBe("not-lost");
  const ash = restore("beacon.axe-01");
  const ashes = (await play(ash)).outcome;
  expect(ashes).toMatchObject({
    code: "confirmation-required",
    reason: expect.stringContaining("whole, cold, dry and empty"),
  });
  const whole = await act({ ...ash, confirm: ashes.confirm });
  expect(whole.elements).toContainEqual(
    // A play interval in the sun warms the cold, dry thing after its return.
    { id: ash.targetId, wetness: "dry", heat: "warm" },
  );
  const journal = async (body: object) => {
    const response = await poster(world.origin)(
      "/v1/runtime/journal",
      { schemaVersion: 1, ...scope, ...body },
      world.owner.credential,
    );
    return (await response.json()) as Record<string, unknown>;
  };
  expect(await journal({ replayTo: (await journal({})).journalHead })).toMatchObject({
    replay: { status: "replayed", matchesLive: true },
  });
});

it("honors the author's refusal even for the starter", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call } = await start("disabled", true, undefined, {
    time: "play",
    policy: { livingOnly: true, allowRestore: false },
  });
  const { token } = (await call("play_start")).value;
  const tried = await call("play_act", { token, action: { kind: "restore", targetId: chair } });
  expect(tried.value.outcome).toMatchObject({ status: "refused", code: "policy-denied" });
});
