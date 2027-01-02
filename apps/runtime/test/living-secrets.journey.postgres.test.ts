// test-tier: 1
// test-seconds: 9
// test-claim: A player's app learns only what its player perceived and can read and settle everything of theirs over HTTP.
// test-reason: The answers come from the local Worker's routes, guest admission and PostgreSQL.
import { expect, it } from "vitest";
import { guestWorlds, journalOf, poster } from "./guest-shared-world.js";

it("keeps a private world's secrets from its players' apps", async ({ onTestFinished }) => {
  const result = (words: string) => ({ happens: true, words });
  const spoiler = "Take the hidden axe.";
  const host = await (await guestWorlds(onTestFinished))("secrets", true, undefined, {
    time: "play",
    refereeScript: { [spoiler]: { kind: "act", act: {}, answers: { first: "yes" } } },
    policy: (policy) => ({
      entities: policy.entities.map((item) =>
        item.id === "beacon.axe-01" ? { ...item, discoverBy: "touch" } : item,
      ),
      games: [
        {
          id: "climb",
          name: "Climb",
          about: "Reach the top.",
          players: { min: 1, max: 2 },
          start: { on: "players" },
          hints: [{ nudge: spoiler, pointer: spoiler, answer: spoiler }],
          hintFallback: "Think it over.",
          tests: [
            {
              id: "leap",
              does: "Leap up the stairs.",
              act: { kind: "moved", spaceId: "beacon.tower" },
              good: result("You land in the tower."),
              fair: result("You stumble."),
              poor: { happens: false, words: "You fall." },
            },
          ],
          endings: [
            {
              id: "top",
              name: "Top",
              how: "Reach the top prepared.",
              says: "Done.",
              when: {
                is: "all",
                of: [
                  { is: "player-in", space: "beacon.tower" },
                  { is: "player-holds", thing: "beacon.axe-01" },
                  { is: "not", of: { is: "elapsed", ms: 1 } },
                ],
              },
              result: "win",
            },
          ],
        },
      ],
    }),
  });
  const { call, world } = host;
  const post = poster(world.origin);
  const started = await call("play_start", {});
  expect(started.error, started.text).toBe(false);
  const { token, world: place, invitation, personaId } = started.value;
  const friend = (await call("play_join", { invitation })).value;
  const scope = { version: 1, ...place };
  const ask = async (route: string, body: object, as = token) => {
    const response = await post(`/v1/runtime/${route}`, { ...scope, ...body }, as);
    return { status: response.status, body: (await response.json()) as Record<string, any> };
  };
  const act = async (action: object, as = token) =>
    (await call("play_act", { token: as, action })).value;
  expect((await act({ kind: "game-start", game: "climb" })).outcome.status).toBe("committed");

  // a) The ending says what kind of thing decides it and the test what to do, never which or how.
  const { playing } = (await call("play_games", { token })).value;
  expect(playing[0]).toMatchObject({ tests: [{ id: "leap", does: "Leap up the stairs." }] });
  expect(playing[0].tests[0]).toEqual({ id: "leap", does: "Leap up the stairs." });
  expect(playing[0].endsWhen[0].when).toEqual({
    is: "all",
    of: [{ is: "player-in" }, { is: "player-holds" }, { is: "not", of: { is: "elapsed", ms: 1 } }],
  });
  expect((await ask("visitors/games", {})).body.playing).toEqual(playing);
  expect(JSON.stringify(playing)).not.toMatch(/beacon\.|stumble|"act"/u);

  // b) Why, by command or event and for either player, is the owner's. A player opens what they perceived.
  await act({ kind: "go", exit: "north" });
  await act({ kind: "say", text: "Alone at last." }, friend.token);
  const owner = world.owner.credential;
  const [said] = await journalOf(host).read(
    `SELECT event_id AS "eventId",command_id AS "commandId" FROM clockgrove.events
     WHERE world_id=$1 AND payload::text LIKE '%Alone at last.%' AND privacy_class='public_scene'`,
    [place.worldId],
  );
  if (!said) throw new Error("Missing the friend's line");
  const denied = { status: 403, body: { error: "authorization_refused" } };
  for (const entry of [{ eventId: said.eventId }, { commandId: said.commandId }]) {
    expect(await ask("why", entry)).toEqual(denied);
    expect(await ask("why", entry, friend.token)).toEqual(denied);
    expect(await ask("flashback", entry)).toEqual(denied);
    expect(await ask("why", entry, owner)).toMatchObject({
      status: 200,
      body: { commandId: said.commandId },
    });
  }
  expect((await ask("visitors/state", { eventIds: [said.eventId] })).body.news).toMatchObject({
    events: [],
    unknownEventIndexes: [0],
  });

  // c) A withheld hint reads as any other. Only the owner learns that it would have told too much.
  expect((await call("play_hint", { token })).value.hint.text).toBe("Think it over.");
  const hint = {
    position: expect.any(String),
    personaId,
    gameId: playing[0].id,
    level: "nudge",
    text: "Think it over.",
    cost: 0,
    outcome: "withheld",
  };
  expect((await ask("visitors/hint-history", {})).body).toEqual({ history: [hint] });
  expect((await call("play_hint", { token, history: true })).value.history).toEqual([hint]);
  expect((await ask("visitors/hint-history", {}, owner)).body).toEqual({
    history: [{ ...hint, ruling: "spoiler", modelStatus: "invalid" }],
  });

  // d) The same route answers a player's assists, past acts and refusals to their app.
  const own = (body: object, as = token) =>
    ask("visitors/state", { ...body, remember: false }, as).then(({ body, status }) => ({
      status,
      body: body.command,
    }));
  const { refusalId } = await act({ kind: "go", exit: "nowhere" });
  const refusal = {
    kind: "go",
    operands: { exit: "nowhere" },
    outcome: { status: "refused", code: "no-exit", reason: "There is no such exit here." },
  };
  const reopened = (await own({ refusalId })).body;
  expect(reopened).toMatchObject({ personaId, refusal });
  expect(reopened).not.toHaveProperty("partitionRevision");
  expect((await own({ refusalId }, friend.token)).body).not.toHaveProperty("refusal");
  const last = (await own({ recent: 1 })).body;
  expect(last.acts).toEqual([reopened.refusal]);
  const before = (await own({ recent: 1, beforeAct: last.earlierAct })).body;
  expect(before.acts).toMatchObject([
    { kind: "go", operands: { exit: "north" }, outcome: { status: "committed" } },
  ]);
  expect((await own({ assists: false })).body.assists).toBe(false);
  expect(await ask("visitors/hint", {})).toMatchObject({
    status: 409,
    body: { code: "hints-off" },
  });
  expect((await own({ assists: "read" })).body.assists).toBe(false);
  expect((await own({ assists: "read" }, friend.token)).body.assists).toBe(true);
  for (const wrong of [
    { assists: "off" },
    { recent: 0 },
    { recent: 51 },
    { refusalId: "" },
    { beforeAct: last.earlierAct },
    { refusalId, recent: 1 },
    { save: { id: "x", kind: "go", outcome: {} } },
  ])
    expect((await own(wrong)).status, JSON.stringify(wrong)).toBe(400);
});
