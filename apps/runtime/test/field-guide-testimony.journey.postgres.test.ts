import { expect } from "vitest";
import { earnElderGuideEditions } from "./world-owner/earned-field-guide.js";
import { elderKitJourney } from "./world-owner/elder-kit-journey.js";
import { guideExperiences } from "./world-owner/guide-experiences.js";
import { openGuideTalk } from "./world-owner/guide-talk.js";
import { nativeWorldCommands } from "./world-owner/native-world-commands.js";
import { cognitionPolicies, rebuildNativeActor } from "./world-owner/rebuild-cognition.js";

const file = "apps/runtime/test/field-guide-testimony.journey.postgres.test.ts";
elderKitJourney(
  file,
  "retains the kit’s attributed reading after revocation",
  "records Tell-weighted hearsay and the exact elder edition as system cognition",
  async (owner) => {
    const contrary = "Do not shelter in fixture.porch.";
    const { author } = await earnElderGuideEditions(owner, contrary);
    const { open, use, recipient, kit, member } = await openGuideTalk(owner);
    const elder = await open(author, member);
    const reader = await open(kit, recipient);
    const documentId = await owner.sql(
      "SELECT document_id FROM clockgrove.actor_documents WHERE kind='field-guide'",
    );
    const edition = { documentId, version: 1 };
    const policies = cognitionPolicies(owner);
    const { belief: beliefPolicy, relationships: relationshipPolicy } = policies;
    const scope = [owner.scope.tenantId, owner.scope.worldId, owner.scope.timelineId, kit, author];
    const priorTrust = await owner.withSqlClient(
      async (client) =>
        (
          await client.query(
            `SELECT (payload->>'magnitude')::int AS magnitude,(payload->>'simulationTime')::float8 AS time FROM clockgrove.cognitive_events
 WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND actor_id=$4 AND event_type='RelationshipRevised'
 AND payload->>'fromActorId'=$4 AND payload->>'toActorId'=$5 AND payload->>'type'='trust' ORDER BY actor_sequence DESC LIMIT 1`,
            scope,
          )
        ).rows[0] as { magnitude: number; time: number } | undefined,
    );
    const learned = async (subject = "fixture.den") =>
      (await guideExperiences(owner, kit, subject, "shelters")).filter(
        (row) => row.belief.provenance.acquisition === "testimony",
      );
    expect(await learned()).toEqual([]);
    expect(
      await use(elder, "grant-edition", "guide.share", {
        ...edition,
        audienceActorIds: [kit],
        recipientActorIds: [kit],
      }),
    ).toMatchObject({ status: "succeeded" });
    const grant = await owner.sql(
      "SELECT event_id FROM clockgrove.cognitive_events WHERE event_type='FieldGuideShared'",
    );
    expect(await learned()).toEqual([]);
    expect(await use(reader, "read-edition", "guide.read", edition)).toMatchObject({
      status: "succeeded",
      result: { ...edition, authorActorId: author },
    });
    expect(await use(reader, "reread-edition", "guide.read", edition)).toMatchObject({
      status: "succeeded",
    });
    const revised = { documentId, version: 2 };
    expect(
      await use(elder, "share-contrary", "guide.share", {
        ...revised,
        audienceActorIds: [kit],
        recipientActorIds: [kit],
      }),
    ).toMatchObject({ status: "succeeded" });
    expect(await use(reader, "read-contrary", "guide.read", revised)).toMatchObject({
      status: "succeeded",
      result: { ...revised, sentences: [expect.objectContaining({ text: contrary })] },
    });
    const revision = BigInt(await owner.sql("SELECT revision FROM clockgrove.partition_states"));
    const time = BigInt(await owner.sql("SELECT max(simulation_time) FROM clockgrove.events"));
    await nativeWorldCommands(owner).advance("after-guide-read", time + 1000n, revision);
    expect(await learned("fixture.porch")).toEqual([]);
    expect(
      await owner.sql(
        "SELECT count(*) FROM clockgrove.guide_readings WHERE edition=2 AND state='processed' AND claims='[]'::jsonb",
      ),
    ).toBe("1");
    const testimony = await learned();
    expect(
      testimony,
      "a successful exact-version guide read should yield one kit-owned system belief and its reading episode",
    ).toHaveLength(1);
    const record = testimony[0]!;
    const system = `system:world:${owner.scope.worldId}`;
    expect(record).toMatchObject({
      beliefWriter: system,
      episodeWriter: system,
      belief: {
        provenance: { ownerActorId: kit, acquisition: "testimony", epistemic: "hearsay" },
      },
      episode: {
        provenance: {
          ownerActorId: kit,
          sources: expect.arrayContaining([expect.objectContaining({ kind: "event", id: grant })]),
        },
      },
    });
    const trust =
      priorTrust === undefined
        ? relationshipPolicy.strangerTrust
        : Math.max(
            0,
            priorTrust.magnitude -
              Math.floor(
                (record.belief.simulationTime - priorTrust.time) /
                  relationshipPolicy.decayIntervalMs,
              ) *
                relationshipPolicy.types.trust.decay,
          );
    expect(record.belief.confidence).toBe(
      Math.floor((beliefPolicy.testimonyConfidence * trust) / 10000),
    );
    expect(await use(elder, "revoke-edition", "guide.revoke", { shareId: grant })).toMatchObject({
      status: "succeeded",
    });
    expect(await use(reader, "after-withdrawal", "guide.read", edition)).toMatchObject({
      status: "failed",
    });
    const rebuilt = await rebuildNativeActor(owner, owner.scope.timelineId, kit, policies);
    expect(
      rebuilt.drafts
        .filter((d) => d.type === "EpisodeRecorded" && d.payload.sourceEventId === grant)
        .map((d) => d.payload),
    ).toEqual([record.episode]);
    expect(
      rebuilt.drafts
        .filter((d) => d.type === "BeliefRevised" && d.payload.episodeId === record.episodeId)
        .map((d) => d.payload),
    ).toEqual([record.belief]);
    expect(await learned()).toEqual(testimony);
  },
);
