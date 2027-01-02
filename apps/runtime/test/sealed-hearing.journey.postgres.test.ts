// test-tier: 1
// test-seconds: 8.5
// test-claim: After sealed orders only the player who lit the lamp hears why the hum stopped.
// test-reason: Settlement by the alarm and subsequent reads of personal history need a served world.
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { guestWorlds, journalOf } from "./guest-shared-world.js";
import { roundsGame } from "./rounds-game.js";

it("cites only the hearing across answers, reasons, notebook and recap after sealed orders", async ({
  onTestFinished,
}) => {
  const start = await guestWorlds(onTestFinished);
  const target = "beacon.hammer";
  const game = roundsGame(target, { orders: { most: 1, kinds: ["light"] } });
  const world = await start("hear", true, undefined, {
    time: "play",
    policy: ({ entities }) => ({
      notebook: true,
      games: [{ ...game, players: { min: 2, max: 2 }, turns: { ...game.turns, acts: ["light"] } }],
      entities: entities.map((item) =>
        item.id === target ? { ...item, light: { flame: true, heat: true } } : item,
      ),
      standingSounds: [
        {
          id: "hum",
          spaceId: "beacon.hall",
          radius: 0,
          silentWhenBurningIn: ["beacon.hall"],
          description: "A low hum.",
          stopped: "The hum stops.",
          returned: "The hum returns.",
        },
      ],
    }),
  });
  const { call } = world;
  const join = async () => (await call("play_join")).value.token as string;
  const actor = await join();
  const token = await join();
  const give = async (player: string, orders: object[]) => {
    const { value } = await call("play_act", {
      token: player,
      action: { kind: "game-orders", gameId: "game-1", round: 1, orders },
    });
    expect(value.outcome, JSON.stringify(value)).toMatchObject({ status: "committed" });
    return value.items;
  };
  // Let the listener take a fresh look after settlement, outside the final order’s response.
  const first = await give(token, []);
  const last = await give(actor, [
    { type: "visitor.sense", payload: { action: { kind: "light", target } } },
  ]);
  await expect
    .poll(async () => (await call("play_games", { token })).value.playing[0].turn.round)
    .toBe(2);
  const hearing = ({ category }: { category: string }) => category === "hearing";
  const answer = [...first, ...(await call("play_look", { token })).value.items].filter(hearing);
  const text = "The hum stops.";
  expect(answer).toEqual([
    {
      category: "hearing",
      text,
      eventIds: [expect.stringMatching(/^perceived:[0-9a-f]{64}$/)],
      change: { kind: "sound-stopped", sound: "A low hum." },
    },
  ]);
  const { eventIds } = answer[0];
  const hearings = await journalOf(world).read(
    "SELECT partition_sequence FROM clockgrove.events WHERE event_type='visitor.hearing'",
  );
  expect(hearings.length).toBeGreaterThan(0);
  for (const row of hearings) {
    const digest = createHash("sha256").update(`hearing:${row.partition_sequence}`).digest("hex");
    expect(eventIds).not.toContain(`perceived:${digest}`);
  }
  const why = await call("play_why", { token, eventIds });
  expect(why.value.events).toEqual([
    {
      eventId: eventIds[0],
      category: "hearing",
      text,
      why: { reasonCode: "direct-target", modality: "sound", causes: [] },
    },
  ]);
  const notes = (await call("play_notebook", { token })).value.entries;
  expect(notes.filter((entry: { eventId: string }) => entry.eventId === eventIds[0])).toMatchObject(
    [{ kind: "perceived", heard: true, text, about: [{ kind: "place", id: "beacon.hall" }] }],
  );
  expect((await call("play_recap", { token })).value.latest.filter(hearing)).toEqual([
    { category: "hearing", text, eventIds },
  ]);
  const own = [...last, ...(await call("play_look", { token: actor })).value.items].filter(hearing);
  expect(own).toMatchObject([
    { text, hearingCause: { act: "light", commandId: expect.any(String) } },
  ]);
  expect((await call("play_notebook", { token: actor })).value.entries).toContainEqual(
    expect.objectContaining({ text, hearingCause: own[0].hearingCause }),
  );
});
