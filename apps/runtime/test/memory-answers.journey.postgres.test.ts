// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 5.6
// test-claim: The runtime disclosure boundary keeps policy-withheld memories out of Talk prompts
//   and records their exclusions under PostgreSQL authorization
import {
  encodeCanonicalNode,
  openConsolidation,
  type RuntimeAuthorizationContext,
  runConsolidation,
  runConsolidationStep,
} from "@clockgrove/application";
import {
  type ContextInspection,
  type DocumentVersionRef,
  decodeConversationSession,
  decodeOpaqueId,
  type RunWalk,
  type TalkReceipt,
} from "@clockgrove/contracts";
import { PostgreSqlActorDocuments, withClientTransaction } from "@clockgrove/persistence";
import { runtimeLexemes } from "@clockgrove/simulator";
import { expect, it } from "vitest";
// biome-ignore format: @ts-expect-error covers only the next line.
// @ts-expect-error -- repository-local JavaScript helpers have no declaration file.
import { applyMigrations, psql, psqlQuery, withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import {
  advanceCommand,
  type DatabaseFixture,
  fixtureConsolidation,
  truthOf,
  withClient,
} from "./world-fixture.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerProcess,
  waitForOwnerSql,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

import { physicalHead, recordPhysicalProgress } from "./world-owner/physical-progress.js";

const FILE = "apps/runtime/test/memory-answers.journey.postgres.test.ts";
const MEMORY_CASE = "answers from the speaker's admitted memories and records disclosure";
const MEMBER = "local-reader-session";
const KEEPER = "fixture.keeper";
const COMPANION = "fixture.companion";
const QUESTION = "Is the snack dish still full?";
const BELIEF = "belief fixture.snack-dish relieves-hunger fixture.keeper (active, confidence 7500)";
const EPISODE =
  "episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood";

// Text the in-page host and the database must split alike: ASCII stems, numbers and scientific
// prefixes, and non-ASCII letters, digits, number forms and case mappings under builtin C.UTF-8.
const TOKENIZER_CORPUS = [
  QUESTION,
  "The keepers were running between snack1 dishes and the 5e1s6e2 jars",
  "xé007",
  "²",
  "½",
  "ing٣s",
  "Ⅻ café naïve über-snacks",
  "\u212Aelvin İstanbul ﬁshing",
  "ΟΔΟΣ cafe\u0301s STRASSE ẞ",
];

it.skipIf(isNativeWorldOwnerChild())(
  "splits memory text like the builtin C.UTF-8 search expression and refuses any other database locale",
  async () => {
    await withDisposableDatabase(async ({ tools, environment }: DatabaseFixture) => {
      await applyMigrations(tools, environment);
      const corpus = `'${JSON.stringify(TOKENIZER_CORPUS).replaceAll("'", "''")}'::json`;
      const database: Record<string, number>[] = JSON.parse(
        await psqlQuery(
          tools,
          environment,
          `SELECT json_agg((SELECT coalesce(json_object_agg(lexeme, array_length(positions, 1)), '{}')
                              FROM unnest(clockgrove.cognitive_search_vector(t.text))) ORDER BY t.n)
             FROM json_array_elements_text(${corpus}) WITH ORDINALITY AS t(text, n)`,
        ),
      );
      const host = TOKENIZER_CORPUS.map((text) => {
        const counts: Record<string, number> = {};
        for (const word of runtimeLexemes(text)) counts[word] = (counts[word] ?? 0) + 1;
        return counts;
      });
      const byText = (rows: Record<string, number>[]) =>
        Object.fromEntries(TOKENIZER_CORPUS.map((text, index) => [text, rows[index]]));
      expect(byText(host)).toEqual(byText(database));

      // A database with any other locale splits words differently; the baseline is refused there.
      const other = `${environment.PGDATABASE}_c`;
      await psql(
        tools,
        { ...environment, PGDATABASE: "postgres" },
        `CREATE DATABASE ${other} OWNER clockgrove_migrator TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER libc LC_COLLATE 'C' LC_CTYPE 'C'`,
      );
      await expect(applyMigrations(tools, { ...environment, PGDATABASE: other })).rejects.toThrow(
        "database locale c C C - is not b C.UTF-8 C.UTF-8 C.UTF-8; recreate: CREATE DATABASE",
      );
    });
  },
  30_000,
);

it.skipIf(isNativeWorldOwnerChild())(
  "owns PostgreSQL and workerd for a world with a disclosure policy",
  async () => {
    for (const [pack, pattern] of [
      ["fixture/reference", "offline embedding route (true|false)"],
      ["fixture+perceptions", "offline embedding route recorded"],
    ] as const)
      await runNativeWorldOwnerProcess(FILE, pack, {
        testNamePattern: pattern,
        queues: true,
        prepare: async (fixture) => {
          await truthOf(fixture)(
            `UPDATE clockgrove.world_memberships
                SET grants = ARRAY(SELECT DISTINCT unnest(grants || ARRAY[
                      'runtime:world-observe', 'runtime:world-command', 'runtime:world-inspect'])),
                    privacy_ceiling = '{"version":1,"allowedCategories":["public_scene","conversation",
                      "private_cognition","operator_evidence"]}'`,
          );
        },
      });
  },
  120_000,
);

// Two orthogonal recorded directions. Each episode fits the configured 512-token
// window alone, but the combined list of witnesses exceeds it.
const WITNESS = "beacon.pilot";
const vector = (axis: number) => Array.from({ length: 1536 }, (_, i) => Number(i === axis));
async function seedEpisode(owner: NativeWorldOwner, type: "resource.offered" | "social.told") {
  const food = type === "resource.offered";
  const id = food ? "episode-a" : "episode-b";
  const event = encodeCanonicalNode({
    type,
    payload: food
      ? { objectId: "beacon.larder", kind: "food", quantity: 1 }
      : { recipientId: WITNESS, subjectId: "beacon.lamp", relation: "storm" },
  });
  const participants = [
    food ? "beacon.master" : "visitor-8",
    WITNESS,
    food ? "_lamp" : "lamp",
    ...Array.from({ length: 54 }, (_, i) =>
      food && i === 0 ? "beacon.larder" : `witness-number-${1000 + i}`,
    ),
  ];
  // As in the readable projection journey, install the historical event and
  // its cognitive evidence together. New offers are closed-world refusals.
  await owner.sql(`INSERT INTO clockgrove.events
      (event_id,tenant_id,world_id,timeline_id,partition_id,space_id,stream_id,stream_sequence,
       partition_sequence,event_type,schema_version,simulation_time,command_id,correlation_id,
       principal_id,privacy_class,payload_hash,attribution,policy_versions,payload,event_bytes)
    SELECT '${id}',tenant_id,world_id,timeline_id,partition_id,space_id,stream_id,
      stream_sequence+1,partition_sequence+1,'${type}',2,simulation_time,command_id,
      correlation_id,principal_id,'public_scene','fixture',attribution,policy_versions,
      jsonb_build_object('kernelEvent','${JSON.stringify(event)}'::jsonb),event_bytes
    FROM clockgrove.events WHERE space_id='beacon.gallery'
    ORDER BY partition_sequence DESC LIMIT 1;
    INSERT INTO clockgrove.cognitive_events (tenant_id,world_id,timeline_id,actor_id,
      actor_sequence,event_id,event_type,schema_version,simulation_time,privacy_class,
      payload,payload_hash,principal_id,command_id,authority_decision_id)
    SELECT tenant_id,world_id,timeline_id,'${WITNESS}', (SELECT coalesce(max(actor_sequence),0)+1
      FROM clockgrove.cognitive_events WHERE actor_id='${WITNESS}'),'${id}','EpisodeRecorded',2,
      simulation_time,'private_cognition',jsonb_build_object('episodeId','${id}',
      'sourceEventType',event_type,'sourceEventId',event_id,'place',jsonb_build_object('spaceId',space_id),
      'participants','${JSON.stringify(participants)}'::jsonb,
      'provenance',jsonb_build_object('epistemic','${food ? "direct" : "hearsay"}','ownerActorId','${WITNESS}',
        'acquisition','${food ? "direct-perception" : "testimony"}','policyVersion','fixture','modelVersion','none',
        'sources',jsonb_build_array(jsonb_build_object('kind','event','id',event_id,'revision',1)))),
      'test-only','system:world:'||world_id,command_id,attribution->>'authorityDecisionId'
    FROM clockgrove.events WHERE event_id='${id}';
    INSERT INTO clockgrove.cognitive_search (tenant_id,world_id,timeline_id,actor_id,event_id,actor_sequence,
      source_kind,source_id,revision,epistemic,content,byte_length,source_hash,principal_id)
    SELECT * FROM clockgrove.cognitive_search_journal WHERE event_id='${id}';
    INSERT INTO clockgrove.embedding_routes
    SELECT tenant_id,world_id,'memory.embedding','google/gemini-embedding-001/1536/truncate-l2-v1/readable-v1',
      'google/gemini-embedding-001',1536 FROM clockgrove.cognitive_search WHERE event_id='${id}'
    ON CONFLICT DO NOTHING;
    INSERT INTO clockgrove.cognitive_embeddings
    SELECT i.tenant_id,i.world_id,i.timeline_id,i.event_id,i.source_kind,i.source_id,i.revision,0,i.source_hash,
      jsonb_build_object('byteStart',0,'byteEnd',i.byte_length),r.alias,r.version,r.model,r.dimension,
      '${JSON.stringify(vector(food ? 0 : 1))}'::public.vector,i.principal_id
    FROM clockgrove.cognitive_search i JOIN clockgrove.embedding_routes r USING (tenant_id,world_id)
    WHERE i.event_id='${id}' AND r.model='google/gemini-embedding-001'`);
}

it.skipIf(!isNativeWorldOwnerChild()).each([false, true, "recorded"] as const)(
  `${MEMORY_CASE} (offline embedding route %s)`,
  async (configured) => {
    let gatewayCalls = 0;
    let recorded: number | undefined;
    let choice = "m0";
    let decisions = 0;
    const embeddingGateway = (request: { url: string }) => {
      const path = new URL(request.url).pathname;
      if (path.endsWith("/embedding-model")) {
        gatewayCalls++;
        if (recorded !== undefined)
          return Response.json({ embeddings: [vector(recorded)], usage: { tokens: 7 } });
      }
      if (path.endsWith("/decision-model") && recorded !== undefined) {
        decisions++;
        return Response.json({
          answers: { q: choice === "refuse" ? { type: "refusal" } : { type: "choice", choice } },
          usage: { inputTokens: 20, outputTokens: 2 },
        });
      }
      return new Response(null, { status: 503 });
    };
    const checkTurn = async (owner: NativeWorldOwner) => {
      const post = (path: string, fields: object) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, MEMBER);
      const open = async (actorId: string) => {
        const result = await post("/v1/runtime/conversations/create", { actorId });
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        return decodeConversationSession(result.body).sessionId;
      };
      const ask = async (sessionId: string, messageId: string, text = QUESTION) => {
        const result = await post("/v1/runtime/talk", { sessionId, messageId, text });
        expect(result.status).toBe(200);
        return (result.body as TalkReceipt).reply.text;
      };
      const inspect = async (sessionId: string) => {
        const result = await post("/v1/runtime/context/inspect", { sessionId, turn: 1 });
        expect(result.status).toBe(200);
        const inspection = result.body as ContextInspection;
        expect(inspection.reassembledHash).toBe(inspection.manifest.manifestHash);
        return inspection.manifest;
      };

      if (configured === "recorded") {
        let turn = 0;
        const recall = async (
          text: string,
          id: string | undefined,
          calls: number,
          embeds = 1,
          marker = "memory_selection",
        ) => {
          const session = await open(WITNESS);
          const before = [gatewayCalls, decisions];
          await ask(session, `recall-${++turn}`, text);
          expect([gatewayCalls, decisions]).toEqual([before[0]! + embeds, before[1]! + calls]);
          const result = await inspect(session);
          expect([gatewayCalls, decisions]).toEqual([before[0]! + embeds, before[1]! + calls]);
          expect(
            result.entries
              .filter((e) => e.source === "episode" && e.decision === "included")
              .map((e) => e.sourceId),
            JSON.stringify([
              turn,
              result.tokenBudget,
              result.entries.map((e) => [e.sourceId, e.rule, e.tokens, e.rank?.semantic]),
            ]),
          ).toEqual(id ? [id] : []);
          return result.entries.find((e) => e.sourceId === marker)?.rule;
        };
        await seedEpisode(owner, "resource.offered");
        recorded = 0;
        const question = "Do you remember when I gave you something to eat?";
        expect(await recall(question, "episode-a", 0)).toBeUndefined();
        const spentBudget = async () => {
          await owner.sql(`INSERT INTO clockgrove.usage_budgets
          (tenant_id,world_id,timeline_id,space_id,scope,category,quantity,period,max_quantity,principal_id)
          SELECT tenant_id,world_id,timeline_id,space_id,'player','model_call','calls','total',0,principal_id
          FROM clockgrove.conversation_sessions JOIN clockgrove.conversation_participants USING (tenant_id,session_id)
          WHERE actor_id='beacon.pilot' LIMIT 1
          ON CONFLICT (tenant_id,world_id,timeline_id,space_id,scope,category,quantity,period) DO UPDATE SET max_quantity=0`);
          const refusedSession = await open(WITNESS);
          const before = [gatewayCalls, decisions];
          await ask(refusedSession, "spent-budget", question);
          expect([gatewayCalls, decisions]).toEqual(before);
          // Refusal also blocks the reply, so the prepared run has no committed turn number.
          const entries: ContextInspection["manifest"]["entries"] = JSON.parse(
            await owner.sql(`SELECT entries FROM clockgrove.context_manifests
            JOIN clockgrove.conversation_turn_fibers USING (tenant_id,session_id,run_id)
            WHERE session_id='${refusedSession}' AND message_id='spent-budget'`),
          );
          expect(entries.find((e) => e.sourceId === "vector")?.rule).toBe("vector_unavailable");
          expect(
            entries.filter((e) => e.source === "episode" && e.decision === "included"),
          ).toEqual([]);
        };
        await spentBudget();
        await owner.sql(
          "UPDATE clockgrove.usage_budgets SET max_quantity=NULL WHERE scope='player' AND category='model_call' AND quantity='calls' AND period='total'",
        );
        await seedEpisode(owner, "social.told");
        // A perfect vector and a lexical hit must both apply disclosure before admission.
        // Only the public testimony names beacon.lamp, omitted from its participants.
        const sessionId = await open(WITNESS);
        const principal = await owner.sql(
          `SELECT principal_id FROM clockgrove.conversation_participants WHERE session_id='${sessionId}'`,
        );
        const authorization: RuntimeAuthorizationContext = {
          tenantId: decodeOpaqueId(owner.scope.tenantId, "TenantId"),
          principalId: decodeOpaqueId(principal.trim(), "PrincipalId"),
          privacyCeiling: { version: 1, allowedCategories: ["conversation", "private_cognition"] },
        };
        const embed = async () => ({
          alias: "memory.embedding",
          version: "google/gemini-embedding-001/1536/truncate-l2-v1/readable-v1",
          vector: vector(0),
        });
        await withClient(owner.fixture.environment, async (client) => {
          for (const route of [embed, undefined]) {
            const result = await withClientTransaction(client, { authorization }, () =>
              new PostgreSqlActorDocuments(client, route).retrieve(
                owner.scope.tenantId,
                sessionId,
                route ? question : "offered",
                (items) => items,
                {
                  actorId: WITNESS,
                  retrievalScopes: ["actor"],
                  withhold: [{ id: "hidden", about: ["beacon.larder", "beacon.lamp"] }],
                },
              ),
            );
            expect(result).toMatchObject({
              candidates: [],
              texts: new Map(),
              manifestEntries: [
                { sourceId: "episode-a", withheldBy: "hidden" },
                ...(route ? [{ sourceId: "episode-b", withheldBy: "hidden" }] : []),
              ],
            });
          }
        });
        expect(await recall(question, "episode-a", 1)).toBe("selection_recorded");
        recorded = 1;
        expect(await recall("Who told you about the storm?", "episode-b", 1)).toBe(
          "selection_recorded",
        );
        expect(await recall("¿Quién te habló de la tormenta?", "episode-b", 1)).toBe(
          "selection_recorded",
        );
        choice = "m1";
        expect(await recall("Quel souvenir?", "episode-a", 1)).toBe("selection_recorded");
        choice = "invented";
        expect(await recall(question, undefined, 1)).toBe("vector_unavailable");
        choice = "refuse";
        expect(await recall(question, undefined, 1)).toBe("vector_unavailable");
        expect(
          await owner.sql(
            `SELECT kind FROM clockgrove.moderation_cases WHERE message_id='recall-${turn}'`,
          ),
        ).toBe("provider_block");
        expect(await recall("beacon.larder", "episode-a", 0, 0)).toBeUndefined();
        expect(await recall("_lamp", "episode-a", 0, 0)).toBeUndefined();
        expect(await recall("Larder", "episode-a", 0, 0)).toBeUndefined();
        // A maximum-size ASCII message spends 256 of 512 tokens. Neither episode fits.
        expect(await recall(question.padEnd(1024, "?"), undefined, 0, 1, "vector")).toBe(
          "vector_unavailable",
        );
        expect(
          await owner.sql(`SELECT quantities->>'calls' FROM clockgrove.usage_events
            JOIN clockgrove.conversation_turn_fibers USING (tenant_id,session_id)
            WHERE message_id='recall-2' AND resource='memory.selection'`),
        ).toBe("1");
        await spentBudget();
        return;
      }

      // The reference memory-answers plan starts with this advance and a meal from the dish.
      const mealTime = 8_700_000_000n;
      const advance = await owner.submit(
        advanceCommand(owner.world, "before-meal", mealTime, null, {
          // The scenario's fast-forward step uses the kernel's full per-call budgets.
          maxInputs: 1024,
          maxEvents: 4096,
        }),
      );
      expect(advance.status, JSON.stringify(advance.body)).toBe(200);
      const revision = BigInt(
        await owner.sql("SELECT revision::text FROM clockgrove.partition_states"),
      );
      const meal = {
        ...advanceCommand(owner.world, "meal", mealTime, revision),
        type: "resource.consume",
        payload: {
          schemaVersion: 1,
          objectId: "fixture.snack-dish",
          consumerId: KEEPER,
          kind: "food",
          quantity: 1,
        },
      };
      const eaten = await owner.submit(meal);
      expect(eaten.status, JSON.stringify(eaten.body)).toBe(200);
      await owner.request(`/scene/perception-passes?${new URLSearchParams(owner.scope)}`, null);
      expect(
        (
          await owner.sql(
            `SELECT count(*) FROM clockgrove.cognitive_search
            WHERE actor_id = '${KEEPER}' AND content IN ('${BELIEF}', '${EPISODE}')`,
          )
        ).trim(),
      ).toBe("2");

      if (!configured) {
        // Exercise production Cron and queue delivery against real cognitive search rows.
        await owner.reconcileDispatches();
        await waitForOwnerSql(
          owner.sql,
          `SELECT count(*) FROM clockgrove.cognitive_embeddings e
          JOIN clockgrove.cognitive_search i USING (tenant_id,world_id,timeline_id,source_kind,source_id,revision,source_hash)
          WHERE i.actor_id='${KEEPER}' AND i.content IN ('${BELIEF}','${EPISODE}')
            AND e.alias='memory.embedding' AND e.model='scripted/word-count-sha256-v1'
            AND e.version='scripted/word-count-sha256-v1/1536/truncate-l2-v1'
            AND e.principal_id='system:world:'||e.world_id`,
          "2",
        );
      }

      const keeper = await open(KEEPER);
      // Both private summaries are valid for the actor; only the first may reach this participant.
      const allowedEvent = await owner.sql(`SELECT event_id FROM clockgrove.cognitive_search
        WHERE actor_id='${KEEPER}' AND content='${EPISODE}'`);
      const withheldEvent = await owner.sql(`SELECT event_id FROM clockgrove.cognitive_search
        WHERE actor_id='${KEEPER}' AND content='${BELIEF}'`);
      const scope = { ...owner.scope, actorId: KEEPER };
      const allowedText = "The keeper remembers the meal.";
      await withClient(owner.fixture.environment, async (client) => {
        const ports = fixtureConsolidation(client);
        const opened = await openConsolidation(ports, {
          scope,
          simulationTime: Number(mealTime),
        });
        if (opened.status !== "opened") throw new Error(`expected a new job, got ${opened.status}`);
        const consolidationId = opened.job.consolidationId;
        expect((await runConsolidationStep(ports, scope, consolidationId)).state).toBe(
          "manifested",
        );
        const documents = new PostgreSqlActorDocuments(client);
        const tenantId = decodeOpaqueId(scope.tenantId, "TenantId");
        const principalId = decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId");
        const system = {
          tenantId,
          principalId,
          privacyCeiling: {
            version: 1 as const,
            allowedCategories: ["private_cognition"] as const,
          },
        };
        const allowed = { text: allowedText, cites: [allowedEvent.trim()] };
        const privateFact = { text: `${BELIEF}.`, cites: [withheldEvent.trim()] };
        const refs: Pick<DocumentVersionRef, "documentId" | "version">[] = [];
        for (const [name, sentences] of [
          ["meal", [allowed]],
          ["private-meal", [allowed, privateFact]],
        ] as const) {
          const result = await documents.summarize(system, {
            ...scope,
            principalId,
            consolidationId,
            changeSetId: `keeper-summary-${name}`,
            path: `summaries/${name}.md`,
            proposal: { sentences },
          });
          if (result.status !== "committed") throw new Error(JSON.stringify(result));
          refs.push(...result.documents);
        }
        const generated = await runConsolidation(
          {
            ...ports,
            summarize: async ({ manifest }) => {
              expect(manifest.items.map((item) => item.eventId)).toEqual(
                expect.arrayContaining([allowedEvent.trim(), withheldEvent.trim()]),
              );
              return { sentences: [allowed] };
            },
          },
          scope,
          consolidationId,
        );
        expect(generated.state).toBe("committed");
        const generatedId = (
          await owner.sql(
            "SELECT document_id FROM clockgrove.actor_documents WHERE path='summaries/consolidation.md'",
          )
        ).trim();
        refs.push({ documentId: generatedId, version: 1 });
        const direct = await documents.summarize(system, {
          ...scope,
          principalId,
          consolidationId,
          changeSetId: "keeper-summary-meal-revision",
          path: "summaries/meal.md",
          expectedVersion: 1,
          proposal: { sentences: [allowed] },
        });
        if (direct.status !== "committed") throw new Error(JSON.stringify(direct));
        refs.push(...direct.documents);
        const readAs = (reader: RuntimeAuthorizationContext) =>
          withClientTransaction(client, { authorization: reader }, () =>
            documents.contents(tenantId, refs),
          );
        expect((await readAs(system)).size).toBe(4);
        const publicTexts = await readAs({
          tenantId,
          principalId: decodeOpaqueId("principal-runtime", "PrincipalId"),
          privacyCeiling: { version: 1, allowedCategories: ["conversation"] },
        });
        expect(publicTexts.size).toBe(2);
        for (const version of [1, 2]) {
          expect(publicTexts.get(`${direct.documents[0]!.documentId}@${version}`)).toBe(
            `${allowedText} [event:${allowedEvent.trim()}]`,
          );
        }
      });
      const answer =
        "I remember: fixture.keeper used some of fixture.snack-dish in fixture.neighborhood (I saw it). I am withholding something I remember.";
      expect(await ask(keeper, "meal-1")).toBe(answer);
      const manifest = await inspect(keeper);
      expect(manifest.entries.some((entry) => entry.rule === "vector_unavailable")).toBe(true);
      expect(gatewayCalls > 0).toBe(configured);
      const episode = manifest.entries.find((entry) => entry.source === "episode");
      expect(episode?.rank?.semantic).toBeUndefined();
      expect(
        manifest.entries.filter(({ source }) => source === "belief" || source === "episode"),
      ).toEqual([
        expect.objectContaining({
          source: "belief",
          sourceId: expect.stringMatching(/^belief:[0-9a-f]{64}$/u),
          decision: "excluded",
          rule: "disclosure_withheld",
          policyRule: "meal-beliefs",
          tokens: 0,
          promptOrder: null,
        }),
        expect.objectContaining({
          source: "episode",
          sourceId: expect.stringMatching(/^episode:[0-9a-f]{64}$/u),
          decision: "included",
        }),
      ]);
      const run = await post("/v1/runtime/runs/inspect", { runId: manifest.runId });
      expect(run.status).toBe(200);
      const prompt = (run.body as RunWalk).runs[0]?.prompt;
      expect(prompt?.privacyClass).toBe("private_cognition");
      expect(prompt?.text).toContain(
        "fixture.keeper used some of fixture.snack-dish in fixture.neighborhood",
      );
      expect(prompt?.text).toContain(allowedText);
      expect(prompt?.text).toContain(`[event:${allowedEvent.trim()}]`);
      expect(prompt?.text).not.toContain(BELIEF);
      expect(prompt?.text).not.toContain(withheldEvent.trim());
      expect(
        manifest.entries.some((entry) =>
          ["summaries/private-meal.md", "summaries/consolidation.md"].includes(entry.label ?? ""),
        ),
      ).toBe(false);
      expect(JSON.parse(prompt?.text ?? "{}").withheld).toBe(1);
      expect(await ask(keeper, "meal-2")).toBe(answer);
      // With no model, it says how it knows what it just said, and says the same when asked again.
      const how = `fixture.keeper used some of fixture.snack-dish in fixture.neighborhood: I saw it.`;
      expect(await ask(keeper, "meal-how", "How do you know?")).toBe(how);
      expect(await ask(keeper, "meal-how", "How do you know?")).toBe(how);

      // An ordinary question is given what was said before, unless the policy keeps the session out.
      const scopes = (edit: string) =>
        owner.sql(`SET session_replication_role = replica;
          UPDATE clockgrove_birth.pack_artifact_resources AS resource
             SET content = edited, sha256 = encode(sha256(edited), 'hex')
            FROM (SELECT path AS at, convert_to(jsonb_set(policy, '{actors}', (SELECT jsonb_agg(
                    CASE WHEN actor->>'actorId' = '${KEEPER}' THEN actor ${edit} ELSE actor END)
                    FROM jsonb_array_elements(policy->'actors') AS actor))::text, 'UTF8') AS edited
                  FROM (SELECT path, convert_from(content, 'UTF8')::jsonb AS policy
                    FROM clockgrove_birth.pack_artifact_resources
                    WHERE resource_kind = 'policies') AS stored
                 WHERE policy->>'type' = 'clockgrove.disclosure-policy') AS changed
           WHERE resource_kind = 'policies' AND path = at;`);
      const readBefore = async (messageId: string) =>
        (
          await owner.sql(`SELECT coalesce(said_message_id, 'none')
            FROM clockgrove.conversation_turn_fibers
            WHERE session_id = '${keeper}' AND message_id = '${messageId}'`)
        ).trim();
      expect(await readBefore("meal-2")).toBe("meal-1:reply");
      await scopes(`|| '{"retrievalScopes":["actor"]}'`);
      await ask(keeper, "meal-3");
      expect(await readBefore("meal-3")).toBe("none");
      expect(await ask(keeper, "meal-how-3", "How do you know?")).toBe(how);
      await scopes("- 'retrievalScopes'");

      const unrelated = await open(KEEPER);
      await ask(unrelated, "sky", "Telescopes?");
      const quiet = await inspect(unrelated);
      expect(quiet.entries.some((e) => e.source === "belief" || e.source === "episode")).toBe(
        false,
      );
      const quietRun = await post("/v1/runtime/runs/inspect", { runId: quiet.runId });
      expect(quietRun.status).toBe(200);
      const quietPrompt = (quietRun.body as RunWalk).runs[0]?.prompt?.text;
      expect(quietPrompt).toContain(allowedText);
      expect(quietPrompt).not.toContain(withheldEvent.trim());
      expect(quietPrompt).not.toContain(BELIEF);

      const companion = await open(COMPANION);
      expect(await ask(companion, "meal-1")).toBe("I don't know.");
      const other = await inspect(companion);
      expect(other.entries.map(({ source }) => source)).toEqual([
        "personality",
        "retrieval",
        "input",
        "retrieval",
        "retrieval",
      ]);
      if (configured) {
        // The public retrievals have settled. Only the native indexing Queue runs during this next gateway attempt.
        const beforeFailure = await physicalHead(owner);
        const gatewayCallsBeforeQueue = gatewayCalls;
        await owner.reconcileDispatches();
        await expect.poll(() => gatewayCalls).toBeGreaterThan(gatewayCallsBeforeQueue);
        await expect
          .poll(() =>
            owner
              .logs()
              .some(
                (line) =>
                  line.includes("world_reactions_delivery_failed") &&
                  line.includes("cognitive-indexing"),
              ),
          )
          .toBe(true);
        const commandId = "advance-after-index-failure";
        const next = await owner.submit(
          advanceCommand(owner.world, commandId, mealTime + 1n, null),
        );
        expect(next.status, JSON.stringify(next.body)).toBe(200);
        await recordPhysicalProgress(
          owner,
          beforeFailure,
          "index",
          commandId,
          FILE,
          `${MEMORY_CASE} (offline embedding route true)`,
        );
      }
    };
    await withNativeWorldOwner(
      checkTurn,
      configured === "recorded"
        ? { embeddingGateway, context: { tokenBudget: 512 }, referenceModel: true }
        : configured
          ? { embeddingGateway }
          : {},
    );
  },
  90_000,
);
