// test-tier: 1
// test-seconds: 8.7
// test-claim: A unanimous account needs the players' own evidence and only a supported account wins.
// test-reason: Requires real guest identities, the notebook replay, command receipts and journal in a served world.
import { decodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import { decodeVisitorCommandResult, visitorRequest } from "../../../packages/client/src/index.js";
import { guestScope, guestWorlds, journalOf, poster } from "./guest-shared-world.js";

it("checks one supported account for everyone still playing", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const question = [
    { ask: "Who arrived first?", answer: "person", event: "joined" },
    { ask: "Where did the first walk end?", answer: "place", event: "moved" },
  ];
  const games = [
    {
      id: "visits",
      name: "Visits",
      about: "Tell what happened.",
      players: { min: 1, max: 3 },
      start: { on: "world" },
      question,
      endings: [
        {
          id: "told",
          name: "Told",
          how: "Give the account.",
          says: "The account holds.",
          result: "win",
          when: { is: "account-held" },
        },
      ],
    },
  ];
  const gameId = "game-1";
  const pending = { action: "game-account", gameId };
  const no = { ...pending, held: false };
  const running = await start("notes", true, undefined, {
    policy: {
      notebook: true,
      games: [...games, { ...games[0], id: "solo", name: "Solo", start: { on: "players" } }],
    },
  });
  const { call, world } = running;
  const journal = journalOf(running);
  const post = poster(world.origin);
  const join = async () => (await call("play_join")).value as { token: string; personaId: string };
  const first = await join();
  const second = await join();
  const gamesOf = async () => (await call("play_games", { token: first.token })).value;
  expect((await gamesOf()).playing[0].question).toEqual(
    question.map(({ event: _event, ...claim }) => claim),
  );
  await call("go", { token: second.token, exit: "north" });
  const scope = await guestScope(world.origin, first.token);
  const confirm = async (
    { token }: typeof first,
    person: string,
    place: string,
    arrival: string,
    walk: string,
    id = gameId,
  ) => {
    const context = await post(
      "/v1/runtime/visitors/state",
      { remember: false, version: 1, ...scope },
      token,
    );
    const { body } = visitorRequest(
      scope as never,
      ((await context.json()) as { command: unknown }).command,
      {
        kind: "commons",
        action: {
          kind: "game-account",
          gameId: id,
          answers: [
            { answer: person, citation: arrival },
            { answer: place, citation: walk },
          ],
        },
      },
    );
    const response = await post("/v1/runtime/commands", body, token);
    const raw = await response.json();
    const result = decodeCanonicalNode(raw) as {
      events: { payload: { fact: unknown } }[];
    };
    expect(
      response.status,
      JSON.stringify(result, (_, v) => (typeof v === "bigint" ? String(v) : v)),
    ).toBe(200);
    const receipt = decodeVisitorCommandResult(raw);
    const fact = result.events[0]?.payload.fact as { held?: boolean };
    expect(receipt.status === "committed" && receipt.accountHeld).toBe(fact.held);
    return fact;
  };
  const transitions = await journal.read(
    "SELECT event_id FROM clockgrove.events WHERE event_type='VisitorTransition' ORDER BY partition_sequence",
  );
  const [arrival, other, walk] = transitions.map((row) => String(row.event_id));
  expect(transitions).toHaveLength(3);
  const who = first.personaId;
  const where = "beacon.gallery";
  const notes = async (token: string) =>
    (await call("play_notebook", { token })).value.entries.map(
      (e: { eventId: string }) => e.eventId,
    );
  // A notebook signs its ids. Only the first player saw the first arrival, and both saw the walk.
  const [seen, late] = [await notes(first.token), await notes(second.token)];
  expect(seen).toHaveLength(3);
  expect(late).toHaveLength(2);
  const [arrivalNote, ...others] = seen.filter((id: string) => !late.includes(id));
  expect(others).toEqual([]);
  // The exact answers and real event ids, but only the other player saw that arrival.
  await call("action", { token: second.token, kind: "game-start", game: "solo" });
  expect(await confirm(second, who, where, arrival!, walk!, "game-2")).toEqual({
    ...no,
    gameId: "game-2",
  });
  const vote = (by: typeof first, person = who, place = where, cite = arrival!) =>
    confirm(by, person, place, cite, walk!);
  for (const [person, place, cite] of [
    [second.personaId, where, arrival],
    [who, "beacon.hall", arrival],
    [who, where, other],
  ]) {
    expect(await vote(first, person, place, cite)).toEqual(pending);
    expect(await vote(second, person, place, cite)).toEqual(no);
  }
  expect(await vote(first)).toEqual(pending);
  expect(await vote(second, second.personaId)).toEqual(pending);
  // Players cite what their notebooks show, so the winning votes use its signed id.
  expect(await vote(second, who, where, arrivalNote)).toEqual(pending);
  expect(await vote(first, who, where, arrivalNote)).toEqual({ ...pending, held: true });
  expect((await gamesOf()).ended).toMatchObject([
    { id: gameId, players: [{ result: "win" }, { result: "win" }] },
  ]);
  await journal.replays();
});
