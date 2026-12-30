// test-tier: 1
// test-seconds: 5
// test-claim: A resident plays from remembered words but cannot read another resident's whisper or a player's name.
// test-reason: Exercise committed perceptions, actor-scoped recall and the answer receipt in PostgreSQL.
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { PLANTED, putResource, visitorFixture } from "./visitor-fixture.js";
import type { DatabaseFixture } from "./world-fixture.js";

it("plays from a remembered whisper and sees another whisper without its words", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const actorId = "beacon.master";
    const prompts: string[] = [];
    const { submit, sql, identity, visitors } = await visitorFixture(
      fixture,
      "planted",
      undefined,
      true,
      async (source) => {
        const path = "actors/pilot.json";
        source.manifest.expectedSeedProjectionHash =
          "676d11ee54744f033e93ada153f79b61b0e64bedb27a9485cd5e445eeed7d634";
        const pilot = decodeResource(source.resources[path]!, path) as Json;
        pilot.placement.space.id = "beacon.hall";
        source.resources[path] = encodeResource(pilot);
        source.manifest.actors.find((item: Json) => item.path === path).sha256 = await sha256Hex(
          source.resources[path],
        );
        for (const [key, fields] of Object.entries({
          clock: { time: "play" },
          visitors: {
            livingOnly: true,
            games: [
              {
                id: "table",
                name: "Table",
                about: "Play.",
                players: { min: 2, max: 2 },
                start: { on: "players" },
                turns: {
                  acts: ["take", "game-agree"],
                  pieces: ["beacon.hammer", "beacon.axe-01"],
                  leaveOnExit: false,
                  characters: [
                    { actorId, fallback: "take", model: { alias: "choose", maxCostMicrousd: 1 } },
                  ],
                  phases: [{ id: "turn", rule: "ordered", end: { count: 1 } }],
                },
                endings: [
                  {
                    id: "late",
                    name: "Late",
                    how: "Wait.",
                    says: "Over.",
                    when: { is: "elapsed", ms: 900000 },
                    result: "neither",
                  },
                ],
              },
            ],
          },
        })) {
          const file = "policies/" + key + ".json";
          await putResource(source, "policies", file, {
            ...(decodeResource(source.resources[file]!, file) as object),
            ...fields,
          });
        }
      },
      () => ({
        async pick(input) {
          prompts.push(JSON.stringify(input));
          const label = input.state.includes("blue heron")
            ? Object.keys(input.options).find((key) => /agree/i.test(String(input.options[key])))
            : undefined;
          return {
            status: "completed",
            label: label ?? "absent",
            model: "choose",
            confidence: null,
            costMicrousd: 0,
            latencyMs: 0,
          };
        },
      }),
    );
    Object.assign(visitors, { playerNameSkeleton: (name: string) => name });
    await submit("join", { name: "Marigold" }, null, undefined, "visitor.join");
    const whisper = (key: string, characterId: string, text: string) =>
      submit(
        key,
        { recipient: { kind: "character", characterId }, text },
        null,
        undefined,
        "visitor.whisper",
      );
    await whisper("past", actorId, "red kite");
    await whisper("heard", actorId, "blue heron, says Marigold");
    await whisper("seen", "beacon.pilot", "silver bittern");
    const act = (key: string, action: object) =>
      submit(key, { action }, null, undefined, "visitor.commons");
    const { value } = await act("start", { kind: "game-start", game: "table" });
    // The oldest whisper became inaccessible before this decision.
    await sql(`CREATE TEMP TABLE fading AS SELECT * FROM clockgrove.cognitive_events
      WHERE actor_id='beacon.master' AND event_type='EpisodeRecorded' AND command_id='past';
      UPDATE fading SET event_id='fading', event_type='EpisodeAccessibilityChanged', schema_version=1,
        actor_sequence=(SELECT max(actor_sequence)+1 FROM clockgrove.cognitive_events WHERE actor_id='beacon.master'),
        payload=jsonb_build_object('episodeId',payload->>'episodeId','accessibility','inaccessible',
          'consolidationId','consolidation-recall','simulationTime',simulation_time,'provenance',payload->'provenance');
      UPDATE fading SET payload_hash='sha256:'||encode(sha256(convert_to(payload::text,'UTF8')),'hex');
      INSERT INTO clockgrove.cognitive_events SELECT * FROM fading`);
    expect(
      await sql("SELECT count(*) FROM clockgrove.cognitive_events WHERE event_id='fading'"),
    ).toBe("1");
    if (value.status !== "committed") throw new Error(JSON.stringify(value));
    expect(
      (await submit("take", { kind: "pickup", objectId: "beacon.axe-01" }, BigInt(value.revision)))
        .value,
    ).toMatchObject({ status: "committed" });
    expect(prompts).toHaveLength(1);
    const { state, options } = JSON.parse(prompts[0]!);
    expect(JSON.parse(state).memory.filter((m: Json) => m.event === "VisitorSpeech")).toEqual([
      expect.objectContaining({ modality: "sound", words: "blue heron, says visitor 1" }),
      expect.objectContaining({ modality: "sight" }),
    ]);
    expect(JSON.parse(state).memory.at(-1)).toMatchObject({
      handling: { act: "picked up", name: "visitor 1", thing: "Axe" },
    });
    for (const known of ["Marigold", identity.personaId, identity.principalId])
      expect(prompts[0]).not.toContain(known);
    expect(prompts[0]).not.toContain("red kite");
    expect(prompts[0]).not.toContain("silver bittern");
    expect(prompts[0]).not.toContain(PLANTED.found);
    expect(Object.values(options).join()).toContain(PLANTED.held);
    expect(
      await sql(
        `SELECT count(*) FROM clockgrove.events WHERE payload#>>'{fact,personaId}'='beacon.master' AND payload#>>'{fact,action}'='game-agree'`,
      ),
    ).toBe("1");
  });
});
