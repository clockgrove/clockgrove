// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 1.8
// test-claim: A confident model score forms the episode the table missed, the validator accepts the
//   recorded score and replay re-forms it with no model, while every fallback and a non-live
//   timeline leave the table's answer.
import { randomUUID } from "node:crypto";
import {
  EpisodeRefusedError,
  executeWorldCommand,
  placeScoredEpisodes,
  recordedSalienceScores,
  recordWorldPerceptions,
  type SalienceScoringCandidate,
  salienceScoringContext,
} from "@clockgrove/application";
import { type CognitiveEventDraft, decodeOpaqueId } from "@clockgrove/contracts";
import {
  canonicalBytes,
  cognitionHash,
  formEpisode,
  perceptionIdOf,
  relationshipIdOf,
  sha256Hex,
} from "@clockgrove/kernel";
import { ScriptedDecider, type ScriptedDecisionStep } from "@clockgrove/model-gateway";
import {
  type PostgreSqlClient,
  PostgreSqlPerceptionStore,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldCommandJournal,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applyMigrations, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { composeArtifactStore, composePrivateArtifactStore } from "../src/cloudflare-entry.js";
import { perceptionReplayPorts } from "../src/perceptions.js";
import { recordSalienceScores } from "../src/salience-scoring.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

const KEYRING = JSON.stringify({
  version: 1,
  current: "salience-kek-1",
  keys: { "salience-kek-1": Buffer.alloc(32, 7).toString("base64url") },
});
const MODEL = "fixture/salience";
const ROUTE = `vercel-ai-gateway/${MODEL}`;
const MODEL_VERSION = MODEL;
const PERCEIVER = "fixture.dependent";
const config = (overrides: Record<string, number> = {}) =>
  JSON.stringify({
    policyVersion: "fixture-salience-v1",
    modelAlias: "fixture.salience",
    model: MODEL,
    confidenceThreshold: 6500,
    maxCalls: 2,
    maxCostMicrousd: 100,
    maxBatchMicrousd: 200,
    ...overrides,
  });
const answer = (label: string, confidence = 0.9): ScriptedDecisionStep => ({
  kind: "answer",
  answer: { type: "choice", label, confidence },
  costUsd: 0.00001,
});
const hashOf = (payload: unknown) => `sha256:${sha256Hex(canonicalBytes(payload))}`;

it("scores the table's unremembered perceptions, records the accepted score and replays it without a model", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld("fixture/reference");
    const provisioned = await provisionTestWorld(fixture, world, "principal-salience");
    const sql = truthOf(fixture);
    const { tenantId, worldId, timelineId } = provisioned.partition.target;
    const { partitionId, streamId, spaceId } = provisioned.partition.route;
    const scope = { tenantId, worldId, timelineId, partitionId };
    const route = { ...scope, streamId };
    const connected = <T>(operation: (client: PostgreSqlClient) => Promise<T>) =>
      withClient(fixture.environment, operation);
    const privateArtifacts = (client: PostgreSqlClient) =>
      composePrivateArtifactStore({ ARTIFACT_KEYRING: KEYRING }, client);
    const principalId = decodeOpaqueId(`system:world:${worldId}`, "PrincipalId");
    const authorization = {
      tenantId: decodeOpaqueId(tenantId, "TenantId"),
      principalId,
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
    } as const;
    const cognition = {
      ...authorization,
      privacyCeiling: { version: 1, allowedCategories: ["public_scene", "private_cognition"] },
    } as const;

    // A live command receipt the candidates cite.
    const commandId = "salience-advance";
    const start = BigInt(await sql("SELECT max(simulation_time) FROM clockgrove.events"));
    await connected((client) =>
      executeWorldCommand(
        commandRequest(provisioned, advanceCommand(world, commandId, start + 1n, null)),
        { journal: new PostgreSqlWorldCommandJournal(client), behavior: provisioned.behavior },
      ),
    );
    const at = BigInt(await sql("SELECT max(simulation_time) FROM clockgrove.events"));

    const perception = (
      sourceEventId: string,
      sourceEventType: string,
      reasonCode: string,
      detailLevel: "full" | "reduced" | "none",
      actorId: string,
      targetId?: string,
    ): CognitiveEventDraft => {
      const perceptionId = perceptionIdOf(sourceEventId, PERCEIVER);
      const payload = {
        perceptionId,
        provenance: {
          ownerActorId: PERCEIVER,
          sources: [{ kind: "event", id: sourceEventId, revision: 1 }],
          acquisition: "direct-perception",
          epistemic: "direct",
          policyVersion: "fixture-perception@1",
          modelVersion: "none",
        },
        sourceEventId,
        sourceEventType,
        sourceRevision: 1,
        reasonCode,
        detailLevel,
        modality: "sight",
        resolverVersion: "fixture-perception@1",
        ...(detailLevel === "none"
          ? {}
          : {
              perceived: {
                simulationTime: Number(at),
                spaceId,
                regionIds: [],
                ...(detailLevel === "reduced" ? {} : { actorId }),
                ...(targetId === undefined || detailLevel === "reduced" ? {} : { targetId }),
              },
            }),
      };
      return {
        schemaVersion: 2,
        eventId: decodeOpaqueId(perceptionId, "EventId"),
        type: "PerceptionRecorded",
        actorId: PERCEIVER,
        simulationTime: at,
        privacyClass: "private_cognition",
        payload,
        payloadHash: hashOf(payload),
      };
    };
    // The kernel fold's output for one command: each perception, then the table's episode if any.
    const commit = async (drafts: readonly CognitiveEventDraft[]) =>
      connected(async (client) => {
        const ports = perceptionReplayPorts(
          client,
          composeArtifactStore({}, client),
          authorization,
        );
        const policy = await new PostgreSqlCommandOwner(client)
          .behaviorPorts(authorization, { ...scope, spaceId })
          .perception.policyFor();
        if (policy === undefined) throw new Error("the reference world perceives nothing");
        // A batch of synthetic source events covers no journal positions: the cursor stays put.
        const cursor = (await ports.store.cursor(authorization, scope)) ?? 0n;
        return recordWorldPerceptions(
          authorization,
          scope,
          policy,
          {
            from: cursor,
            to: cursor,
            perceptions: drafts.flatMap((draft) => {
              const episode = formEpisode(draft);
              return [
                { commandId, draft },
                ...(episode === undefined ? [] : [{ commandId, draft: episode }]),
              ];
            }),
          },
          ports,
          { observeSalience: true },
        );
      });
    const episodes = async (policyVersion: string) =>
      JSON.parse(
        await sql(
          `SELECT coalesce(json_agg(json_build_object('eventId', event_id, 'payloadHash', payload_hash,
                    'payload', payload) ORDER BY actor_sequence), '[]')
             FROM clockgrove.cognitive_events
            WHERE event_type = 'EpisodeRecorded' AND actor_id = '${PERCEIVER}'
              AND payload->'salience'->>'policyVersion' = '${policyVersion}'`,
        ),
      ) as { eventId: string; payloadHash: string; payload: Record<string, unknown> }[];

    const died = perception(
      "event:salience-died",
      "lifecycle.died",
      "explicit-subscriber",
      "full",
      "fixture.keeper",
    );
    const taken = perception(
      "event:salience-taken",
      "resource.transferred",
      "explicit-subscriber",
      "full",
      "fixture.companion",
      "fixture.keeper",
    );
    const missed = perception(
      "event:salience-missed",
      "lifecycle.died",
      "explicit-subscriber",
      "none",
      "fixture.keeper",
    );
    const told = perception(
      "event:salience-told",
      "social.told",
      "direct-target",
      "full",
      "fixture.companion",
      PERCEIVER,
    );

    // A demonstration's recipient seeing it at reduced detail from the space: the table scores 3.
    const shown = perception(
      "event:salience-shown",
      "social.demonstrated",
      "space-contents",
      "reduced",
      "fixture.companion",
    );

    // Entry 4: the table forms the told episode at commit, the testimony fast path the reduced
    // demonstration's; detail none and testimony are no candidates.
    const pass = await commit([died, taken, missed, told, shown]);
    expect(pass.recorded).toBe(7);
    expect(pass.salienceCandidates).toEqual([
      { commandId, draft: died },
      { commandId, draft: taken },
    ]);
    const table = await episodes("clockgrove-salience@2");
    expect(table.map(({ payload }) => payload.sourceEventId)).toEqual(["event:salience-told"]);
    expect(
      (await episodes("clockgrove-testimony-salience@1")).map(({ payload }) => [
        payload.sourceEventId,
        payload.salience,
      ]),
    ).toEqual([
      [
        "event:salience-shown",
        {
          policyVersion: "clockgrove-testimony-salience@1",
          score: 4,
          threshold: 4,
          reason: "witness",
        },
      ],
    ]);
    expect(await episodes("clockgrove-salience-model@1")).toEqual([]);
    const candidates = pass.salienceCandidates!;

    // Entry 2: the perceiver's edges to the participants are read by ID, never capped per actor.
    const requested: { actorIds: readonly string[]; touched: readonly unknown[] }[] = [];
    await connected((client) =>
      salienceScoringContext(cognition, scope, candidates, {
        store: {
          relationshipHistory: (auth, at, request) => {
            requested.push(request);
            return new PostgreSqlPerceptionStore(client).relationshipHistory(auth, at, request);
          },
        },
        snapshots: new PostgreSqlSnapshotStore(client),
      }),
    );
    expect(requested).toHaveLength(1);
    expect(requested[0]!.actorIds).toEqual([]);
    expect(requested[0]!.touched).toHaveLength(8);
    expect(requested[0]!.touched).toContainEqual({
      actorId: PERCEIVER,
      relationshipId: relationshipIdOf(worldId, PERCEIVER, "fixture.keeper", "trust"),
    });

    // Entries 1 and 2: confident salient scores form model episodes recording the accepted score.
    const adapter = new ScriptedDecider({ [ROUTE]: [answer("score:7"), answer("score:6")] });
    const results = await recordSalienceScores(
      connected,
      { SALIENCE_SCORING_CONFIG: config() },
      route,
      candidates,
      privateArtifacts,
      adapter,
    );
    expect(adapter.calls).toHaveLength(2);
    expect(adapter.calls.map(({ state }) => JSON.parse(state))).toEqual([
      {
        sourceEventType: "lifecycle.died",
        actorId: "fixture.keeper",
        targetId: null,
        detailLevel: "full",
        role: "witness",
        relationships: [],
        personality: {
          traits: ["cautious"],
          preferences: ["fixture.cedar"],
          aversions: ["fixture.herb"],
          communicationStyle: "inquisitive",
        },
      },
      {
        sourceEventType: "resource.transferred",
        actorId: "fixture.companion",
        targetId: "fixture.keeper",
        detailLevel: "full",
        role: "witness",
        relationships: [],
        personality: {
          traits: ["cautious"],
          preferences: ["fixture.cedar"],
          aversions: ["fixture.herb"],
          communicationStyle: "inquisitive",
        },
      },
    ]);
    const expected = [
      formEpisode(died, { score: 7, modelVersion: MODEL_VERSION })!,
      formEpisode(taken, { score: 6, modelVersion: MODEL_VERSION })!,
    ];
    expect(
      results.map(({ status, score, confidenceBp, episodeId }) => ({
        status,
        score,
        confidenceBp,
        episodeId,
      })),
    ).toEqual([
      { status: "picked", score: 7, confidenceBp: 9000, episodeId: expected[0]!.payload.episodeId },
      { status: "picked", score: 6, confidenceBp: 9000, episodeId: expected[1]!.payload.episodeId },
    ]);
    const scored = await episodes("clockgrove-salience-model@1");
    expect(scored).toEqual(
      expected.map((episode) => ({
        eventId: episode.eventId,
        payloadHash: episode.payloadHash,
        payload: episode.payload,
      })),
    );
    // The episode names the model that scored it, not a deterministic step.
    expect(
      scored.map(({ payload }) => (payload.provenance as { modelVersion: string }).modelVersion),
    ).toEqual([MODEL_VERSION, MODEL_VERSION]);
    expect(scored.map(({ payload }) => payload.salience)).toEqual([
      { policyVersion: "clockgrove-salience-model@1", score: 7, threshold: 4, reason: "witness" },
      { policyVersion: "clockgrove-salience-model@1", score: 6, threshold: 4, reason: "witness" },
    ]);

    // Entry 3: the validator accepts the recorded score and refuses one it does not support.
    const propose = (draft: CognitiveEventDraft) =>
      connected((client) =>
        new PostgreSqlPerceptionStore(client).proposeEpisode(cognition, scope, {
          commandId,
          draft,
        }),
      );
    expect(await propose(expected[0]!)).toEqual({
      status: "linked",
      episodeId: expected[0]!.eventId,
    });
    for (const salience of [
      { policyVersion: "clockgrove-salience-model@1", score: 3, threshold: 4, reason: "witness" },
      {
        policyVersion: "clockgrove-salience-model@1",
        score: 7,
        threshold: 4,
        reason: "participant",
      },
    ]) {
      const payload = { ...expected[0]!.payload, salience };
      const refused = propose({ ...expected[0]!, payload, payloadHash: hashOf(payload) });
      await expect(refused).rejects.toBeInstanceOf(EpisodeRefusedError);
      await expect(refused).rejects.toMatchObject({ code: "episode-salience-unsupported" });
    }
    {
      const payload = {
        ...expected[0]!.payload,
        provenance: { ...(expected[0]!.payload.provenance as object), modelVersion: "none" },
      };
      const refused = propose({ ...expected[0]!, payload, payloadHash: hashOf(payload) });
      await expect(refused).rejects.toBeInstanceOf(EpisodeRefusedError);
      await expect(refused).rejects.toMatchObject({ code: "episode-salience-unsupported" });
    }
    // Entry 5: every fallback leaves the table's answer (no episode) standing.
    const fresh = await commit([
      perception(
        "event:salience-died-2",
        "lifecycle.died",
        "explicit-subscriber",
        "full",
        "fixture.keeper",
      ),
      perception(
        "event:salience-meal",
        "resource.consumed",
        "explicit-subscriber",
        "full",
        "fixture.companion",
        "fixture.dish",
      ),
    ]);
    const later = fresh.salienceCandidates as readonly SalienceScoringCandidate[];
    expect(later).toHaveLength(2);
    const fallback = async (
      env: { SALIENCE_SCORING_CONFIG?: string },
      steps: readonly ScriptedDecisionStep[],
      at = route,
    ) => {
      const scripted = new ScriptedDecider({ [ROUTE]: steps });
      const outcome = await recordSalienceScores(
        connected,
        env,
        at,
        later,
        privateArtifacts,
        scripted,
      );
      return {
        calls: scripted.calls.length,
        results: outcome.map(({ status, detail, episodeId }) => ({ status, detail, episodeId })),
      };
    };
    expect(await fallback({}, [answer("score:9")])).toEqual({ calls: 0, results: [] });
    expect(await fallback({ SALIENCE_SCORING_CONFIG: config() }, [])).toEqual({
      calls: 2,
      results: [
        { status: "failed", detail: "unavailable", episodeId: null },
        { status: "failed", detail: "unavailable", episodeId: null },
      ],
    });
    expect(
      await fallback({ SALIENCE_SCORING_CONFIG: config() }, [
        answer("score:9", 0.5),
        answer("score:9", 0.5),
      ]),
    ).toEqual({
      calls: 2,
      results: [
        { status: "low-confidence", detail: null, episodeId: null },
        { status: "low-confidence", detail: null, episodeId: null },
      ],
    });
    expect(
      await fallback({ SALIENCE_SCORING_CONFIG: config({ maxCalls: 1 }) }, [
        answer("cant_tell"),
        answer("score:9"),
      ]),
    ).toEqual({
      calls: 1,
      results: [
        { status: "cant-tell", detail: null, episodeId: null },
        { status: "over-budget", detail: "calls", episodeId: null },
      ],
    });
    const perceptionId = perceptionIdOf("event:salience-meal", PERCEIVER);
    const expectedFallback = {
      requestId: sha256Hex(canonicalBytes(["episode-salience", worldId, timelineId, perceptionId])),
      perceptionId,
      status: "over-budget",
      score: null,
      confidenceBp: null,
      detail: "calls",
      episodeId: null,
    };
    const evidence = await connected(async (client) =>
      (await privateArtifacts(client)).get(cognition, {
        ...scope,
        spaceId,
        artifactId: decodeOpaqueId(
          `salience:${sha256Hex(canonicalBytes([scope, expectedFallback]))}`,
          "ArtifactId",
        ),
      }),
    );
    expect(evidence.ref.privacyClass).toBe("private_cognition");
    expect(JSON.parse(new TextDecoder().decode(evidence.bytes))).toEqual(expectedFallback);
    expect(
      await fallback({ SALIENCE_SCORING_CONFIG: config({ maxBatchMicrousd: 0 }) }, [
        answer("score:9"),
        answer("score:9"),
      ]),
    ).toEqual({
      calls: 0,
      results: [
        { status: "over-budget", detail: "shared-budget", episodeId: null },
        { status: "over-budget", detail: "shared-budget", episodeId: null },
      ],
    });

    // Entry 6: a timeline with no live receipt is never scored.
    expect(
      await fallback({ SALIENCE_SCORING_CONFIG: config() }, [answer("score:9")], {
        ...route,
        timelineId: decodeOpaqueId("timeline-not-live", "TimelineId"),
      }),
    ).toEqual({ calls: 0, results: [] });
    expect(await episodes("clockgrove-salience-model@1")).toEqual(scored);

    // The call goes through the world's chosen gateway; an unknown gateway resolves no key.
    const routed = new ScriptedDecider({ [`openrouter/${MODEL}`]: [answer("cant_tell")] });
    await recordSalienceScores(
      connected,
      {
        SALIENCE_SCORING_CONFIG: config({ maxCalls: 1 }),
        MODEL_GATEWAY: "openrouter",
        OPENROUTER_API_KEY: randomUUID(),
      },
      route,
      later,
      privateArtifacts,
      routed,
    );
    expect(routed.calls.map(({ route: { provider } }) => provider)).toEqual(["openrouter"]);
    await expect(
      recordSalienceScores(
        connected,
        {
          SALIENCE_SCORING_CONFIG: config(),
          MODEL_GATEWAY: "unknown-gateway",
          VERCEL_AI_GATEWAY_API_KEY: randomUUID(),
        },
        route,
        later,
        privateArtifacts,
      ),
    ).rejects.toThrow("salience scoring has no decision route");

    // Entry 3: replay re-forms the scored episodes from their recorded scores with no model call,
    // each where it was stored, though perceptions of a later command followed them.
    const stored = JSON.parse(
      await sql(
        `SELECT json_agg(json_build_object('type', event_type, 'eventId', event_id, 'actorId', actor_id,
                  'schemaVersion', schema_version, 'simulationTime', simulation_time::text,
                  'privacyClass', privacy_class, 'payload', payload, 'payloadHash', payload_hash)
                  ORDER BY actor_sequence)
           FROM clockgrove.cognitive_events WHERE actor_id = '${PERCEIVER}'`,
      ),
    ).map((row: CognitiveEventDraft & { simulationTime: string }) => ({
      ...row,
      simulationTime: BigInt(row.simulationTime),
    })) as CognitiveEventDraft[];
    expect(stored.at(-1)!.type).toBe("PerceptionRecorded");
    const unscored = stored.filter(
      ({ type, payload }) =>
        type !== "EpisodeRecorded" ||
        (payload.salience as { policyVersion: string }).policyVersion !==
          "clockgrove-salience-model@1",
    );
    const replayed = placeScoredEpisodes(unscored, recordedSalienceScores(stored));
    expect(replayed.map(({ eventId }) => eventId)).toEqual(stored.map(({ eventId }) => eventId));
    expect(cognitionHash(replayed)).toBe(cognitionHash(stored));
    expect(adapter.calls).toHaveLength(2);
  });
}, 60_000);
