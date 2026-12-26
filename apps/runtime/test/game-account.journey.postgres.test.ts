// test-tier: 1
// test-seconds: 40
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
  for (const notebook of [false, true]) {
    const running = await start(notebook ? "notes" : "empty", true, undefined, {
      policy: { notebook, games },
    });
    const { call, world } = running;
    const journal = journalOf(running);
    const post = poster(world.origin);
    const join = async () =>
      (await call("shared_join")).value as { token: string; personaId: string };
    const first = await join();
    const second = await join();
    const gamesOf = async () => (await call("shared_games", { token: first.token })).value;
    expect((await gamesOf()).playing[0].question).toEqual(
      question.map(({ event: _event, ...claim }) => claim),
    );
    await call("shared_go", { token: second.token, exit: "north" });
    const scope = await guestScope(world.origin, first.token);
    const confirm = async (
      { token }: typeof first,
      person: string,
      place: string,
      arrival: string,
      walk: string,
    ) => {
      const context = await post("/v1/runtime/visitors/context", { version: 1, ...scope }, token);
      const { body } = visitorRequest(scope as never, await context.json(), {
        kind: "commons",
        action: {
          kind: "game-account",
          gameId,
          answers: [
            { answer: person, citation: arrival },
            { answer: place, citation: walk },
          ],
        },
      });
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
    const giveUp = async (token: string) =>
      call("shared_commons", { token, kind: "game-give-up", gameId });
    if (!notebook) {
      // Even supplying the real journal ids, without any notebook entries, cannot win.
      await giveUp(second.token);
      for (const person of [who, second.personaId])
        for (const place of ["beacon.hall", where, "beacon.tower"])
          expect(await confirm(first, person, place, arrival!, walk!)).toEqual(no);
      expect((await gamesOf()).ended).toEqual([]);
      continue;
    }
    const notes = async (token: string) =>
      (await call("shared_notebook", { token })).value.entries.map(
        (e: { eventId: string }) => e.eventId,
      );
    expect(await notes(first.token)).toContain(arrival);
    expect(await notes(second.token)).toContain(walk);
    expect(await notes(second.token)).not.toContain(arrival);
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
    expect(await vote(second)).toEqual(pending);
    expect(await vote(first)).toEqual({ ...pending, held: true });
    expect((await gamesOf()).ended).toMatchObject([
      { id: gameId, players: [{ result: "win" }, { result: "win" }] },
    ]);
    await journal.replays();
  }
});
