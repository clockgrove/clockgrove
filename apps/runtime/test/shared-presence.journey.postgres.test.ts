// test-tier: 1
// test-seconds: 50
// test-claim: Stepping out retains a player's vote, and their next act restores them with the peer notice and intervening clock changes.
// test-reason: The authorized roster, body and repeatable receipt cross the Worker and PostgreSQL.
import { expect, it } from "vitest";
import { decodeVisitorReceipt, visitorRequest } from "../../../packages/client/src/index.js";
import { guestWorlds, journalOf, poster } from "./guest-shared-world.js";

it("returns an absent player with their own clock report and peer notice", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const started = await start("presence", true, undefined, {
    time: "play",
    policy: ({ spaces }) => ({
      steppedOutBody: "out",
      spaces: spaces.map((room) => (room.id === "beacon.gallery" ? { ...room, dark: true } : room)),
    }),
  });
  const { call, world } = started;
  const { read } = journalOf(started);
  const mine = (await call("start_world", { key: "ours" })).value;
  const friend = (await call("enter_world", { invitation: mine.invitation })).value;
  expect(friend.others).toEqual([{ personaId: mine.personaId }]);
  const send = poster(world.origin);
  const post = async (path: string, body: object) => {
    const response = await send("/v1/runtime/" + path, body, friend.token);
    expect(response.status, path).toBe(200);
    return response.json();
  };
  const app = async (action: Parameters<typeof visitorRequest>[2]) => {
    const context = await post("visitors/context", { version: 1, ...mine.world });
    const { body } = visitorRequest(mine.world, context, action);
    return decodeVisitorReceipt(await post("commands", body));
  };
  const act = async (tool: string, fields: object) => {
    const { value } = await call(tool, { token: mine.token, ...fields });
    expect(value, tool).toMatchObject({ outcome: { status: "committed" } });
    return value.outcome;
  };
  const absent = [{ personaId: friend.personaId, steppedOut: "out" }];
  expect((await act("shared_leave", { stepOut: true, peer: friend.personaId })).others).toEqual(
    absent,
  );
  expect(await act("shared_sleep", { minutes: 9 })).toMatchObject({
    others: absent,
    waitingFor: [friend.personaId],
  });
  await act("shared_go", { exit: "north" });
  await act("shared_go", { exit: "south" });
  const refused = (await call("shared_leave", { token: mine.token, peer: friend.personaId })).value
    .outcome;
  expect(refused).toMatchObject({ status: "refused", others: absent, clockChanges: [] });
  const say = { kind: "say", text: "Back." } as const;
  const returned = await app(say);
  expect(returned.steppedOutBy).toBe(mine.personaId);
  expect(returned.others).toEqual([{ personaId: mine.personaId }]);
  expect(returned.clockChanges).toEqual([{ act: "move", elapsedMs: "120000" }]);
  expect
    .soft(
      await read(
        `SELECT event_type FROM clockgrove.events
     WHERE event_id = command_id || ':event:0'
       AND command_id IN (SELECT command_id FROM clockgrove.events
         WHERE event_type = 'visitor.standing' AND payload->>'returned' = 'true')`,
      ),
    )
    .toEqual([{ event_type: "VisitorSpeech" }]);
  const again = await app(say);
  expect(again.steppedOutBy).toBeUndefined();
  expect(again.clockChanges).toEqual([]);
  await app({ kind: "wait", allowSkip: true });
  await app({ kind: "stand", stepOut: true });
  expect((await act("shared_sleep", { minutes: 3 })).others).toEqual(absent);
  const back = (await call("shared_say", { token: friend.token, text: "Morning." })).value.outcome;
  expect(back.clockChanges).toEqual([{ act: "wait", elapsedMs: "180000" }]);
  expect(back.steppedOutBy).toBeUndefined();
  await act("shared_leave", { stepOut: true });
  expect((await app(say)).others).toEqual([{ personaId: mine.personaId, steppedOut: "out" }]);
  // The only way out in the dark is the crossing this player remembers.
  await app({ kind: "move", exit: "north" });
  await app({ kind: "stand", stepOut: true });
  await app({ kind: "move", exit: "south" });
  const journal = async (fields: object) => {
    const answer = await send(
      "/v1/runtime/journal",
      { schemaVersion: 1, ...mine.world, ...fields },
      world.owner.credential,
    );
    return (await answer.json()) as Record<string, unknown>;
  };
  expect(await journal({ replayTo: (await journal({})).journalHead })).toMatchObject({
    replay: { status: "replayed", matchesLive: true },
  });
});
