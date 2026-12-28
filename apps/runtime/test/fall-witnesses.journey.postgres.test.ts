// test-tier: 1
// test-seconds: 20
// test-claim: Only full sight of a player falling identifies them in guest history and resident memory.
// test-reason: Both projections must agree across recovery and PostgreSQL place departure.
import { expect, it } from "vitest";
import { guestWorlds } from "./guest-shared-world.js";
import { undoing } from "./private-world-undo-fixture.js";
import { truthOf } from "./world-fixture.js";

it.for(["visible", "covered", "remote"])(
  "screens a fall from guests and residents when behind cover (%s)",
  async (scenario, { onTestFinished }) => {
    const hidden = scenario !== "visible";
    const hall = "beacon.hall",
      desk = "beacon.desk",
      tower = "beacon.tower";
    const { world, fixture, call } = await (await guestWorlds(onTestFinished))(
      "witness",
      true,
      undefined,
      {
        time: "play",
        steadyWeather: true,
        modelsOff: true,
        tellDeeds: scenario !== "remote",
        behavior:
          scenario !== "remote"
            ? {}
            : {
                places: [
                  { placeId: "beacon.below", spaces: ["beacon.gallery", hall, "beacon.store"] },
                  { placeId: "beacon.above", spaces: [tower] },
                ],
              },
        policy: ({ entities }) => ({
          livingOnly: true,
          entities: entities.map((e) => (e.id === desk ? { ...e, cover: "behind" } : e)),
          game: { harm: true },
          actLengths: { care: 1 },
          playerNeeds: {
            dangers: [
              { spaceId: hall, warnings: [{ afterMs: 0, text: "Smoke." }], fatalAfterMs: 60000 },
            ],
            setback: {
              wakeSpaceId: scenario === "remote" ? tower : "beacon.gallery",
              drop: [],
              healthCost: 1700,
              extinguish: true,
            },
          },
        }),
      },
    );
    const sql = truthOf(fixture as never);
    const { start, command, look } = undoing(world, call, sql);
    const mine = await start();
    const { scope, token, personaId } = mine;
    if (hidden)
      expect(
        (await call("play_act", { token, action: { kind: "hide", target: desk } })).value.outcome
          .status,
      ).toBe("committed");
    let reply = (await call("shared_sleep", { token, minutes: 1, key: "nap" })).value;
    if (reply.outcome.status === "pending")
      reply = (await call("shared_retry", { token, retry: reply.outcome.retry })).value;
    const friend = (await call("enter_world", { invitation: mine.invitation })).value;
    await look(friend);
    const action = { kind: "fatal", agree: ["harm", "fatal"] };
    const confirmCommandId = await command(
      scope,
      mine,
      "visitor.care",
      { action },
      "confirmation-required",
    );
    const id = await command(scope, mine, "visitor.care", { action, confirmCommandId });
    const { items } = await look(friend);
    if (hidden) {
      expect(items).not.toContainEqual(expect.objectContaining({ category: "fall" }));
      expect(items).not.toContainEqual(expect.objectContaining({ personId: personaId }));
    } else
      expect(items).toContainEqual(
        expect.objectContaining({ category: "fall", personId: personaId, placeId: hall }),
      );
    const memories = await sql(`SELECT coalesce(json_agg(json_build_array(actor_id,event_type,
    coalesce(payload->'participants',payload#>'{perceived,actorId}')) ORDER BY actor_sequence),'[]')
    FROM clockgrove.cognitive_events WHERE command_id='${id}' AND payload->>'sourceEventType'='visitor.care'`);
    expect(JSON.parse(memories)).toEqual(
      hidden
        ? []
        : [
            ["beacon.master", "PerceptionRecorded", personaId],
            ["beacon.master", "EpisodeRecorded", [personaId]],
          ],
    );
  },
);
