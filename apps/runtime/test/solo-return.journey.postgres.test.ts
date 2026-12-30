// test-tier: 1
// test-seconds: 40
// test-claim: A returning player reads their own acts, refusals and map, and what befell what is theirs while a resident lived on.
// test-reason: Two real guests cross the Worker, PostgreSQL and a world whose resident eats and drinks.
import { expect, it, onTestFinished } from "vitest";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";
import { facts } from "./living-play.js";
import { truthOf } from "./world-fixture.js";

it("tells the visit and the absence", async () => {
  const [chair, glass, hammer] = ["beacon.chair", "beacon.glass", "beacon.hammer"];
  const { call, fixture, world } = await (await guestWorlds(onTestFinished))(
    "return",
    true,
    undefined,
    {
      time: "play",
      behavior: {
        ownership: {
          schemaVersion: 1,
          claims: {
            standing: "stays",
            lapse: { afterMs: 1_200_000, warnMs: 600_000, tending: ["keep"] },
          },
        },
        // The Keeper can hold things and walks to eat and drink, so time must pass a resident's steps.
        wellbeing: {
          schemaVersion: 1,
          criticalHealth: 2000,
          healthLossPerInterval: 100,
          healthRecoveryPerInterval: 0,
          thirstPerInterval: 50,
          urgentHunger: 7000,
          urgentThirst: 7000,
        },
      },
      facts: [
        ...facts(chair, { mass: 4000, material: "wood" }),
        ...facts(hammer, { mass: 500, material: "steel" }),
      ],
      policy: () => ({ livingOnly: true, notebook: true }),
    },
  );
  const play = async (tool: string, args: Record<string, unknown>) => {
    const { value, error, text } = await call(tool, args);
    expect(error, text).toBe(false);
    return value;
  };
  const ada = (await play("play_start", { name: "Ada", time: "play" })) as {
    token: string;
    invitation: string;
  };
  const ben = await play("play_join", { invitation: ada.invitation, name: "Ben" });
  expect(ben.away).toBeUndefined();
  const act = async (who: { token: string }, action: object) =>
    (await play("play_act", { token: who.token, action })).outcome;
  await act(ada, { kind: "own-claim", objectId: chair });
  await act(ada, { kind: "own-allow", objectId: chair, to: ben.personaId });
  await act(ada, { kind: "own-claim", objectId: glass });
  const { refusalId } = await play("play_act", {
    token: ada.token,
    action: { kind: "go", exit: "west" },
  });
  const acts = [
    { kind: "own-claim", operands: { objectId: chair } },
    { kind: "own-allow", operands: { objectId: chair, to: ben.personaId } },
    { kind: "own-claim", operands: { objectId: glass } },
    {
      kind: "go",
      operands: { exit: "west" },
      outcome: { status: "refused", code: "no-exit", refusalId },
    },
  ];
  const book = await play("play_notebook", { token: ada.token });
  expect(book.acts).toMatchObject(acts);
  const [arrival] = book.entries;
  expect(await play("play_why", { token: ada.token, eventIds: [arrival.eventId] })).toMatchObject({
    events: [{ eventId: arrival.eventId, you: true, text: "You arrived." }],
  });
  const recap = await play("play_recap", { token: ada.token, map: true });
  expect(recap.acts).toMatchObject(acts);
  expect(recap.places).toMatchObject([
    {
      spaceId: "beacon.hall",
      name: "Lighthouse hall",
      exits: [{ name: "north" }, { name: "east" }],
    },
  ]);
  await play("play_leave", { token: ada.token });
  await act(ben, { kind: "carry", act: "pickup", thingId: hammer });
  await act(ben, { kind: "hit", toolId: hammer, targetId: chair });
  await act(ben, { kind: "sleep", minutes: 20 });
  const back = await play("play_join", { token: ada.token });
  expect(back.away.lines).toEqual([
    "Day 1 00:04 Chair is marked. Ben did it.",
    "Day 1 00:21 Your claim on Chair lapsed. It was last tended on Day 1 00:01.",
    "Day 1 00:23 Your claim on Glass lapsed. It was last tended on Day 1 00:03.",
  ]);
  const sql = truthOf(fixture as never);
  const partitionId = await sql(`SELECT partition_id FROM clockgrove.journal_events
    WHERE event_type='VisitorTransition' ORDER BY journal_position DESC LIMIT 1`);
  // However much goes by after what they last did, the account still starts there.
  await sql(`BEGIN;
    SET LOCAL session_replication_role=replica;
    INSERT INTO clockgrove.journal_events OVERRIDING SYSTEM VALUE
      SELECT (jsonb_populate_record(last, jsonb_build_object('event_id', 'gone-' || n,
          'command_id', 'gone-' || n, 'event_type', 'growth.integrated', 'principal_id', NULL,
          'attribution', '{}'::jsonb, 'payload', '{}'::jsonb,
          'stream_sequence', last.stream_sequence + n, 'partition_sequence', last.partition_sequence + n,
          'journal_position', nextval(pg_get_serial_sequence('clockgrove.journal_events', 'journal_position'))))).*
        FROM clockgrove.journal_events AS last, generate_series(1, 4100) AS n
        WHERE last.partition_id='${partitionId}' AND last.partition_sequence=(SELECT head_sequence
          FROM clockgrove.timeline_partitions WHERE partition_id='${partitionId}');
    UPDATE clockgrove.streams SET current_sequence=current_sequence+4100 WHERE partition_id='${partitionId}';
    UPDATE clockgrove.timeline_partitions SET head_sequence=head_sequence+4100
      WHERE partition_id='${partitionId}';
    UPDATE clockgrove.partition_states SET covered_head_sequence=covered_head_sequence+4100
      WHERE partition_id='${partitionId}';
    COMMIT`);
  const scope = await guestScope(world.origin, back.token);
  const late = await poster(world.origin)(
    "/v1/runtime/visitors/away",
    { version: 1, ...scope },
    back.token,
  );
  expect(await late.json()).toMatchObject({ away: back.away });
});
