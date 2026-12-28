// test-tier: 1
// test-seconds: 50
// test-claim: Only full sight of a player falling identifies them in guest history and resident memory.
// test-reason: Both projections must agree across recovery and PostgreSQL place departure.
import { expect, it } from "vitest";
import { recalledEpisodeText } from "../../../packages/persistence/src/memory-recall.js";
import { guestWorlds } from "./guest-shared-world.js";
import { undoing } from "./private-world-undo-fixture.js";
import { truthOf } from "./world-fixture.js";

it.for(["visible", "covered", "remote visible", "remote covered"])(
  "screens a fall from guests and residents when behind cover (%s)",
  async (scenario, { onTestFinished }) => {
    const hidden = scenario.endsWith("covered");
    const remote = scenario.startsWith("remote");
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
        tellDeeds: true,
        modelsOff: true,
        behavior: !remote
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
          carrying: true,
          game: { harm: true, visitors: { maximum: 4 } },
          actLengths: { care: 0, hide: 0, use: 0, pickup: 0 },
          playerNeeds: {
            harmSteps: { blow: 10000 },
            setback: {
              wakeSpaceId: remote ? tower : "beacon.gallery",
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
    const friend = (await call("enter_world", { invitation: mine.invitation })).value;
    const play = async (token: string, action: object) => {
      const { outcome } = (await call("play_act", { token, action })).value;
      expect(outcome).toMatchObject({ status: "committed" });
    };
    // Keep both players and the keeper in place through the confirmed fall.
    const agree = { kind: "harm-agreement", choice: "present" };
    await play(token, agree);
    await play(friend.token, agree);
    const toolId = "beacon.hammer";
    await play(friend.token, { kind: "carry", act: "pickup", thingId: toolId });
    await play(friend.token, { kind: "strike", toolId, targetId: personaId });
    if (hidden) await play(token, { kind: "hide", target: desk });
    const before = await look(friend);
    expect((before.people ?? []).map((person: { id: string }) => person.id)).toEqual(
      hidden ? [] : [personaId],
    );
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
    if (!hidden) {
      const row = JSON.parse(
        await sql(`SELECT json_build_object('source_id',s.source_id,
        'source_event_type',e.payload->>'sourceEventType','perception',p.payload,'content',s.content)
        FROM clockgrove.cognitive_events e JOIN clockgrove.cognitive_search s USING (tenant_id,world_id,timeline_id,actor_id,event_id)
        JOIN clockgrove.cognitive_events p ON p.event_id=e.payload#>>'{perceptionIds,0}' AND p.actor_id=e.actor_id
        WHERE e.command_id='${id}' AND e.event_type='EpisodeRecorded' AND e.payload->>'sourceEventType'='visitor.care'`),
      );
      expect(recalledEpisodeText(row.content, row)).toBe(
        `episode visitor.care ${personaId} in ${hall}. I saw visitor ${personaId} fall.`,
      );
    }
  },
);
