// test-tier: 1
// test-seconds: 30
// test-claim: A witness and investigator get different senses, reach and grip from their own starts.
// test-reason: Exercise real guest admissions, projections and actions across separate Worker requests.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";

it("gives each investigator their own abilities and explains a possible lift", async ({
  onTestFinished,
}) => {
  const hammer = "beacon.hammer";
  const { call } = await (await guestWorlds(onTestFinished))("mystery", true, undefined, {
    time: "play",
    policy: ({ spaces, mobility }) => ({
      mobility: {
        ...mobility,
        archetypes: mobility!.archetypes.map((kind) =>
          kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
        ),
      },
      carrying: true,
      fastenings: [
        {
          id: "lock",
          kind: "lock",
          on: { spaceId: "beacon.hall", exit: "north" },
          keyId: hammer,
          withstands: 60,
        },
      ],
      bodies: [{ id: "visitor" }, { id: "investigator" }, { id: "witness" }, { id: "porter" }],
      spaces: spaces.map((room) =>
        room.id === "beacon.hall"
          ? {
              ...room,
              exits: [...room.exits, { name: "sill", to: "beacon.gallery", way: { high: true } }],
            }
          : room,
      ),
      games: [
        {
          id: "watch",
          name: "Watch",
          about: "Keep watch.",
          players: { min: 1, max: 1 },
          start: { on: "players" },
          starts: {
            allocation: { by: "order" },
            initial: [{ id: "watcher" }],
            late: { refuse: "Full." },
          },
          endings: [
            {
              id: "home",
              name: "Home",
              how: "Bring the hammer.",
              says: "Solved.",
              result: "win",
              others: "win",
              when: { is: "thing-in", thing: hammer, space: "beacon.gallery" },
            },
          ],
        },
        {
          id: "case",
          name: "Case",
          about: "Find the clue.",
          players: { min: 2, max: 3 },
          start: { on: "players" },
          starts: {
            allocation: { by: "choice" },
            invitedBody: "porter",
            roleBodies: [{ role: "world-guest", body: "investigator" }],
            initial: [
              { id: "reader", holding: { id: "badge", name: "Inspector" } },
              { id: "listener", body: "witness" },
            ],
            late: { reserved: [{ id: "last" }] },
          },
          endings: [
            {
              id: "home",
              name: "Home",
              how: "Bring the hammer.",
              says: "Solved.",
              result: "win",
              others: "win",
              when: { is: "thing-in", thing: hammer, space: "beacon.gallery" },
            },
          ],
        },
      ],
    }),
    facts: [
      { subject: "beacon.chest", fact: "mass", value: 60000 },
      { subject: "beacon.chest", fact: "people", value: 2 },
      { subject: "beacon.chest", fact: "size", value: "two-person" },
      { subject: hammer, fact: "mass", value: 30000 },
      { subject: "investigator", fact: "hands", value: 3 },
      { subject: "investigator", fact: "mends", value: ["wood"] },
      { subject: "investigator", fact: "reach", value: "long" },
      { subject: "investigator", fact: "senses", value: ["sight", "touch"] },
      { subject: "investigator", fact: "strength", value: "strong" },
      { subject: "porter", fact: "reach", value: "long" },
      { subject: "porter", fact: "strength", value: "strong" },
      { subject: "witness", fact: "senses", value: ["touch", "hearing"] },
    ],
  });
  const join = async () => (await call("shared_join")).value;
  const a = await join(),
    b = await join(),
    c = await join();
  const act = async (token: string, kind: string, args: object) =>
    expect((await call("shared_commons", { token, kind, ...args })).value.outcome.status).toBe(
      "committed",
    );
  const look = async (token: string) => (await call("shared_look", { token })).value;
  expect((await look(a.token)).abilities).toMatchObject({ body: "visitor", strength: "ordinary" });
  await act(a.token, "game-start", { game: "case", startId: "reader" });
  const gameId = "game-1";
  for (const other of [b, c]) {
    await act(a.token, "game-invite", { gameId, personaId: other.personaId });
    await act(other.token, "game-join", { gameId, ...(other === b && { startId: "listener" }) });
  }
  const first = await look(a.token),
    second = await look(b.token);
  expect(first.abilities).toMatchObject({
    body: "investigator",
    strength: "strong",
    hands: 3,
    reach: "long",
    mends: ["wood"],
  });
  expect(first.withoutHearing).toBe(true);
  expect(second.abilities).toMatchObject({ body: "witness", senses: ["touch", "hearing"] });
  expect(second.place.description).not.toEqual(first.place.description);
  expect((await look(c.token)).abilities).toMatchObject({ body: "porter", hands: 2 });
  const objectId = "beacon.chest";
  const lift = async (personId: string) =>
    (await call("shared_commons", { token: a.token, kind: "lift", objectId, personId })).value
      .outcome;
  expect(await lift(b.personaId)).toMatchObject({ code: "cannot-help" });
  expect(await lift(c.personaId)).toMatchObject({ status: "committed" });
  await act(c.token, "accept", { help: "lift", objectId, personId: a.personaId });
  expect((await look(a.token)).loadGrams).toBe(30000);
  expect((await look(c.token)).loadGrams).toBe(30000);
  await act(c.token, "let-go", {});
  const force = async (token: string) =>
    (await call("play_act", { token, action: { kind: "force", target: "north" } })).value.outcome;
  expect(await force(b.token)).toMatchObject({ fastening: "held" });
  expect(await force(a.token)).toMatchObject({ fastening: "forced" });
  const go = async (token: string) =>
    (await call("shared_go", { token, exit: "sill" })).value.outcome;
  expect(await go(b.token)).toMatchObject({
    code: "out-of-reach",
    reason: expect.stringContaining("leg up"),
  });
  expect(await go(c.token)).toMatchObject({ status: "committed" });
  const take = async (token: string) =>
    (await call("shared_carry", { token, act: "pickup", thingId: hammer })).value.outcome;
  expect(await take(b.token)).toMatchObject({
    code: "too-much",
    reason: expect.stringContaining("different build"),
  });
  expect(await take(a.token)).toMatchObject({ status: "committed" });
  await act(b.token, "game-start", { game: "watch" });
  expect((await look(b.token)).abilities).toMatchObject({ body: "visitor", strength: "ordinary" });
});
