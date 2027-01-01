// test-tier: 1
// test-seconds: 19
// test-claim: Members and guests play together through the living tools, with the same public names, perceptions and game.
// test-reason: Exercises issuer verification, the real Worker and PostgreSQL from two independent MCP connections.
import { decodeObservationRequest } from "@clockgrove/contracts";
import { expect, it, onTestFinished } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
import { member } from "./account-tools.js";
import { guestWorlds, poster } from "./guest-shared-world.js";
import type { Body } from "./lighthouse-world.js";

it("plays a named game with a guest as a signed-in visitor", async () => {
  const start = await guestWorlds(onTestFinished);
  const opening = "The lamp is out.";
  const { world, call } = await start("accounts", true, undefined, {
    time: "play",
    refereeScript: { "Try north.": { kind: "act", act: {}, answers: { first: "no" } } },
    policy: {
      opening,
      notebook: true,
      games: [
        {
          id: "race",
          name: "Race",
          about: "Reach the gallery.",
          players: { min: 2, max: 2 },
          start: { on: "players" },
          score: {
            name: "Sights",
            points: [{ id: "here", worth: 2, when: { is: "player-in", space: "beacon.hall" } }],
          },
          hints: [{ nudge: "Try north.", pointer: "Take the stairs.", answer: "Go north." }],
          endings: [
            {
              id: "up",
              name: "Up",
              how: "Reach the gallery.",
              says: "At the top.",
              when: { is: "player-in", space: "beacon.gallery" },
              result: "win",
              others: "loss",
            },
          ],
        },
      ],
    },
  });
  const account = await member(world.origin, world.player.credential);
  const owner = await member(world.origin, world.owner.credential);
  const post = poster(world.origin);
  const a = await account("play_join", { name: "Ada" });
  const identity = await post("/v1/runtime/guests/join", world.scope, world.player.credential);
  expect(await identity.json()).toEqual({
    principalId: world.player.principalId,
    personaId: a.personaId,
  });
  expect(a).toMatchObject({ opening, look: { place: { id: "beacon.hall" } } });
  expect(Object.keys(a).indexOf("opening")).toBeLessThan(Object.keys(a).indexOf("look"));
  expect(await account("play_join", { name: "Other" })).toMatchObject({ error: "name-fixed" });
  expect((await call("play_join", { name: "ＡＤＡ" })).value.error).toBe("name-taken");
  const b = (await call("play_join", { name: "Ben" })).value;
  expect(b.look.people).toEqual([{ name: "Ada", id: a.personaId, kind: "visitor" }]);
  expect(JSON.stringify(b)).not.toContain(world.player.principalId);
  expect(JSON.stringify(b)).not.toContain("local-player");
  const direct = await post(
    "/v1/runtime/visitors/state",
    { version: 1, ...world.scope },
    world.player.credential,
  );
  expect(((await direct.json()) as Body).people).toEqual([
    { name: "Ben", id: b.personaId, kind: "visitor" },
  ]);
  const guest = async (name: string, args = {}) =>
    (await call(name, { token: b.token, ...args })).value;
  const play = async (name: string, args = {}) => account(name, { token: a.token, ...args });
  const act = async (action: object) => (await play("play_act", { action })).outcome;
  expect((await play("play_look")).look.people).toEqual([
    { name: "Ben", id: b.personaId, kind: "visitor" },
  ]);
  const say = { key: "once", action: { kind: "say", text: "Hello Ben." } };
  const said = await play("play_act", say);
  expect(said.outcome.status).toBe("committed");
  expect((await play("play_act", say)).outcome).toEqual(said.outcome);
  expect((await guest("play_look")).speech).toMatchObject([
    { speaker: { name: "Ada" }, text: "Hello Ben." },
  ]);
  await guest("play_act", { action: { kind: "say", text: "Hello Ada." } });
  const response = await post(
    "/v1/runtime/visitors/state",
    { consume: true, version: 1, ...world.scope },
    world.player.credential,
  );
  const state = (await response.json()) as Body;
  expect(state).toMatchObject({
    ok: true,
    command: { personaId: a.personaId },
    news: { items: expect.any(Array) },
  });
  const heard = state.news;
  expect(heard.speech).toMatchObject([{ speaker: { name: "Ben" }, text: "Hello Ada." }]);
  const eventIds = heard.items.at(-1).eventIds;
  expect((await play("play_why", { eventIds })).events).toMatchObject([{ eventId: eventIds[0] }]);
  expect((await play("play_recap")).opening).toBe(opening);
  expect((await play("play_notebook")).entries).toContainEqual(
    expect.objectContaining({ said: "Hello Ada." }),
  );
  const asOwner = (path: string, body: object) =>
    post("/v1/runtime/" + path, body, world.owner.credential);
  const scope = { version: 1, ...world.scope };
  const context = await (await asOwner("visitors/state", { ...scope, remember: false })).json();
  const { version: _version, ...place } = decodeObservationRequest(scope);
  const { body } = visitorRequest(place, (context as { command: unknown }).command, {
    kind: "join",
    name: "Ora",
  });
  expect((await asOwner("commands", body)).status).toBe(200);
  const first = (await (await asOwner("visitors/state", scope)).json()) as Body;
  expect(Object.keys(first)[0]).toBe("opening");
  expect(first.opening).toBe(opening);
  const observer = await owner("play_join", { name: "Ora" });
  expect(observer.opening).toBeUndefined();
  expect((await owner("play_recap", { token: observer.token })).opening).toBe(opening);
  expect((await owner("play_why", { token: observer.token, eventIds })).events).toEqual([]);
  expect(await act({ kind: "game-start", game: "race" })).toMatchObject({ status: "committed" });
  const gameId = (await play("play_games")).playing[0].id;
  await act({ kind: "game-invite", gameId, personaId: b.personaId });
  expect((await guest("play_games")).invitations).toMatchObject([{ players: [{ name: "Ada" }] }]);
  await guest("play_act", { action: { kind: "game-join", gameId } });
  expect((await play("play_games")).playing[0].players).toMatchObject([
    { name: "Ada", score: 2 },
    { name: "Ben", score: 2 },
  ]);
  expect((await play("play_hint", { gameId })).hint.text).toBe("Try north.");
  expect(await act({ kind: "go", exit: "missing" })).toMatchObject({
    status: "refused",
    code: "no-exit",
    reason: "There is no such exit here.",
  });
  const privateGame = (await call("play_start", { name: "River" })).value;
  const visitor = await account("play_join", { invitation: privateGame.invitation, name: "Fern" });
  const target = { token: visitor.token };
  const attempt = { ...target, key: "missing", action: { kind: "go", exit: "missing" } };
  const failed = await account("play_act", attempt);
  expect(failed.outcome.code).toBe("no-exit");
  expect((await account("play_why", target)).refusal.outcome.refusalId).toBe(failed.refusalId);
  expect(
    (await call("play_remove", { token: privateGame.token, personId: visitor.personaId })).value
      .removed,
  ).toBe(true);
  for (const reply of [
    await account("play_act", attempt),
    await account("play_why", { ...target, refusalId: failed.refusalId }),
    await account("play_worlds", target),
    await account("play_join", target),
    await account("play_join", { worldId: privateGame.world.worldId }),
    await account("play_look", target),
  ])
    expect(reply).toMatchObject({
      error: "player-removed",
      reason: "You were removed from this world.",
    });
  const home = await account("play_start", { name: "Amy", key: "home" });
  expect(home.opening).toBe(opening);
  const token = home.token;
  expect(
    (await account("play_act", { token, action: { kind: "go", exit: "north" } })).outcome.status,
  ).toBe("committed");
  expect((await account("play_undo", { token })).look.place.id).toBe("beacon.hall");
  expect((await owner("play_look", { token })).error).toBe("invalid-destination");
  expect((await account("play_join", { worldId: home.world.worldId })).opening).toBeUndefined();
  expect((await account("play_recap", { token })).opening).toBe(opening);
  expect((await account("play_worlds")).worlds).toContainEqual(
    expect.objectContaining({ worldId: home.world.worldId }),
  );
  const { invitation } = await account("play_invite", { token });
  const invited = await owner("play_join", { invitation, name: "Ray" });
  expect(invited).toMatchObject({ opening, look: { people: [{ name: "Amy" }] } });
  expect((await owner("play_recap", { token: invited.token })).opening).toBe(opening);
  // Town owners retain their protected membership even when they also play.
  expect(await account("play_remove", { token, personId: invited.personaId })).toMatchObject({
    error: "removal-refused",
  });
  const invite = await account("play_invite", { token });
  const friend = (await call("play_join", { invitation: invite.invitation, name: "Sam" })).value;
  expect(friend.opening).toBe(opening);
  expect(await account("play_remove", { token, personId: friend.personaId })).toMatchObject({
    removed: true,
  });
});
