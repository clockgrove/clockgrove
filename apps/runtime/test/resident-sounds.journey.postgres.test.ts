// test-tier: 1
// test-seconds: 30
// test-claim: Residents remember only the sounds that start or stop in their room when a lamp
//   travels, its last oil is poured away and a burning desk turns to ash.
// test-reason: Player actions and timed fire must reach private episodes through the live journal.
import { expect, it } from "vitest";
import { desk, facts, gallery, journey, keeper, hammer as lamp } from "./living-play.js";

it("remembers sounds crossing a threshold and sources spent by pouring and fire", async (ctx) => {
  const sound = (id: string) => ({
    id,
    description: id,
    radius: 0,
    stopped: "Gone.",
    returned: "Back.",
  });
  const { act, run, ada, read, replays } = await journey(ctx, {
    tellDeeds: true,
    stacks: { hammer: ["oil", 2] },
    facts: facts(desk, { material: "paper" }),
    elementClasses: [{ material: "paper", status: "confirmed", class: "tinder" }],
    policy: ({ entities }) => ({
      livingOnly: true,
      carrying: true,
      game: { fire: true },
      actLengths: {
        pickup: 0,
        light: 0,
        move: 0,
        hold: 0,
        "amount-divide": 0,
        "amount-join": 0,
      },
      entities: entities.map((item) =>
        item.id === lamp ? { ...item, name: "Lamp", light: true } : item,
      ),
      standingSounds: [
        { ...sound("tick"), entityId: lamp },
        { ...sound("hum"), spaceId: gallery, silentWhenBurningIn: [gallery] },
        { ...sound("creak"), entityId: desk },
      ],
    }),
  });
  await act({ kind: "carry", act: "pickup", thingId: lamp });
  await act({ kind: "light", target: lamp });
  await act({ kind: "go", exit: "north" });
  await act({ kind: "go", exit: "south" });
  const action = { kind: "hold", objectId: lamp, targetId: desk };
  const { outcome } = await run("play_act", { token: ada.token, action });
  expect(outcome.code).toBe("confirmation-required");
  await act({ ...action, confirm: outcome.confirm });
  const divided = await act({ kind: "amount-divide", objectId: lamp, quantity: 1 });
  const oil = divided.counted.find(({ id }: { id: string }) => id !== lamp);
  await act({ kind: "amount-join", objectId: lamp, withObjectId: oil.id });
  await act({ kind: "sleep", minutes: 1 });
  const heard = await read(`SELECT p.actor_id, p.payload#>>'{perceived,standingSound}' AS words
    FROM clockgrove.cognitive_events p JOIN clockgrove.cognitive_events e
      ON e.payload#>>'{perceptionIds,0}' = p.event_id AND e.event_type = 'EpisodeRecorded'
    WHERE p.event_type = 'PerceptionRecorded' AND p.payload->>'sourceEventType' = 'visitor.hearing'
    ORDER BY p.actor_id, p.actor_sequence`);
  const pilot = "beacon.pilot";
  const stop = (actor_id: string, what: string) => ({
    actor_id,
    words: `I heard a sound stop: ${what} Gone.`,
  });
  const start = (actor_id: string, what: string) => ({
    actor_id,
    words: `I heard a sound start again: ${what} Back.`,
  });
  expect(heard).toEqual([
    stop(keeper, "tick"),
    start(keeper, "tick"),
    stop(keeper, "tick"),
    stop(keeper, "creak"),
    start(pilot, "tick"),
    stop(pilot, "hum"),
    stop(pilot, "tick"),
    start(pilot, "hum"),
  ]);
  await replays();
});
