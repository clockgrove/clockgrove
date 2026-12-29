// test-tier: 1
// test-seconds: 20
// test-claim: The keeper remembers the actor and target of fire changes and only a closed lid covers a lamp.
// test-reason: Exercises living commands through the private perception and episode journal.
import { expect, it } from "vitest";
import { desk, facts, hammer, journey, keeper } from "./living-play.js";

it("remembers ignition, pouring and closing a lid only where seen", async (ctx) => {
  const chest = "beacon.chest",
    jug = "beacon.axe-01";
  const { act, run, ada, read, replays } = await journey(ctx, {
    tellDeeds: true,
    policy: ({ entities }) => ({
      livingOnly: true,
      carrying: true,
      game: { fire: true },
      actLengths: { pickup: 0, light: 0, hold: 0, pour: 0, placeInContainer: 0, fasten: 0 },
      fastenings: [
        { id: "lid", kind: "latch", on: { entityId: chest }, withstands: 10, fastened: false },
      ],
      entities: entities.map((item) => (item.id === hammer ? { ...item, light: true } : item)),
    }),
    elementClasses: [{ material: "oak", class: "wood", status: "confirmed" }],
    facts: [
      ...facts(jug, { amount: 1, capacity: 1, holds: "water" }),
      ...facts(desk, { material: "oak" }),
    ],
  });
  for (const thingId of [hammer, jug]) await act({ kind: "carry", act: "pickup", thingId });
  await act({ kind: "light", target: hammer });
  const action = { kind: "hold", objectId: hammer, targetId: desk };
  const { outcome } = await run("play_act", { token: ada.token, action });
  expect(outcome.code).toBe("confirmation-required");
  await act({ ...action, confirm: outcome.confirm });
  await act({ kind: "pour", objectId: jug, into: desk });
  await act({ kind: "put", objectId: hammer, containerId: chest });
  const memories = () =>
    read(`SELECT p.actor_id, p.payload#>>'{perceived,actorId}' AS who,
p.payload#>>'{perceived,lightAction}' AS act, p.payload#>>'{perceived,targetId}' AS target
FROM clockgrove.cognitive_events p JOIN clockgrove.cognitive_events e ON e.payload#>>'{perceptionIds,0}'=p.event_id AND e.event_type='EpisodeRecorded'
WHERE p.payload#>'{perceived,lightAction}' IS NOT NULL ORDER BY p.actor_sequence`);
  const saw = (act: string, target: string) => ({
    actor_id: keeper,
    who: ada.personaId,
    act,
    target,
  });
  const prior = [saw("light", hammer), saw("light", desk), saw("put out", desk)];
  expect(await memories()).toEqual(prior);
  await act({ kind: "fasten", target: chest });
  expect(await memories()).toEqual([...prior, saw("cover", hammer)]);
  await replays();
});
