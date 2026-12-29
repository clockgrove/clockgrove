// test-tier: 1
// test-seconds: 48
// test-claim: The keeper remembers both fuel transitions of a lamp under an open lid.
// test-reason: Scheduled commands and private episodes meet at the PostgreSQL journal.
import { expect, it, type TestContext } from "vitest";
import { gallery, hall, journey, hammer as lamp } from "./living-play.js";

const low = "The brass lamp sputters.";
const out = "The brass lamp dies.";
const light = { kind: "light", target: lamp };
const chest = "beacon.chest";
const minute = { kind: "sleep", minutes: 1 };

function start(ctx: TestContext) {
  return journey(ctx, {
    tellDeeds: true,
    stacks: { hammer: ["oil", 2, { lowAt: 1, low, out }] },
    policy: ({ spaces, entities }) => ({
      livingOnly: true,
      carrying: true,
      actLengths: {
        light: 0,
        move: 0,
        placeInContainer: 0,
        pickup: 0,
        "amount-divide": 0,
        "amount-join": 0,
      },
      fastenings: [
        { id: "lid", kind: "latch", on: { entityId: chest }, withstands: 10, fastened: false },
      ],
      spaces: spaces.map((room) =>
        room.id === hall
          ? { ...room, dark: true, lights: [gallery] }
          : room.id === gallery
            ? { ...room, dark: true }
            : room,
      ),
      entities: entities.map((item) =>
        item.id === lamp ? { ...item, name: "Brass lamp", light: true } : item,
      ),
    }),
    behavior: {
      processes: [
        {
          id: "wick",
          firstAtMs: 60000n,
          periodMs: 60000n,
          principalId: "steward",
          command: {
            type: "amount.settle",
            payload: {
              schemaVersion: 1,
              kind: "oil",
              objectId: lamp,
              quantity: 1,
              change: "use",
              when: { burning: true },
            },
          },
        },
      ],
    },
  });
}

it("remembers a lamp running low and going out without inventing a doer", async (ctx) => {
  const { act, read, replays } = await start(ctx);
  await act(light);
  await act({ kind: "put", objectId: lamp, containerId: chest });
  await act(minute);
  await act(minute);
  expect(
    await read(`SELECT p.actor_id,p.payload#>>'{perceived,lightAction}' AS action,p.payload#>>'{perceived,targetId}' AS target,p.payload#>>'{perceived,actorId}' AS who
FROM clockgrove.cognitive_events p JOIN clockgrove.cognitive_events e ON e.payload#>>'{perceptionIds,0}'=p.event_id AND e.event_type='EpisodeRecorded'
WHERE p.payload#>>'{perceived,lightAction}' IN ('run low','go out') ORDER BY p.actor_sequence`),
  ).toEqual(
    ["run low", "go out"].map((action) => ({
      actor_id: "beacon.master",
      target: lamp,
      action,
      who: null,
    })),
  );
  await replays();
});
