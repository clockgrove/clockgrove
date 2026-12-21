import {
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
    await runNativeWorldOwnerProcess(FILE, "fixture/reference", {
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

it.skipIf(!isNativeWorldOwnerChild()).each([false, true])(
  `${MEMORY_CASE} (offline embedding route %s)`,
  async (configured) => {
    let gatewayCalls = 0;
    const embeddingGateway = (request: { url: string }) => {
      if (new URL(request.url).pathname.endsWith("/embedding-model")) gatewayCalls++;
      return new Response(null, { status: 503 });
    };
    const checkTurn = async (owner: NativeWorldOwner) => {
      const post = (path: string, fields: object) =>
        owner.request(path, { version: 1, ...owner.scope, ...fields }, MEMBER);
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

      const open = async (actorId: string) =>
        decodeConversationSession(
          (await post("/v1/runtime/conversations/create", { actorId })).body,
        ).sessionId;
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
        "I remember: episode resource.consumed fixture.keeper fixture.snack-dish in fixture.neighborhood. I am withholding something I remember.";
      expect(await ask(keeper, "meal-1")).toBe(answer);
      const manifest = await inspect(keeper);
      expect(manifest.entries.some((entry) => entry.rule === "vector_unavailable")).toBe(
        configured,
      );
      expect(gatewayCalls > 0).toBe(configured);
      const episode = manifest.entries.find((entry) => entry.source === "episode");
      expect(typeof episode?.rank?.semantic).toBe(configured ? "undefined" : "string");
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
      expect(prompt?.text).toContain(EPISODE);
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

      const unrelated = await open(KEEPER);
      await ask(unrelated, "sky", "Telescopes?");
      const quiet = await inspect(unrelated);
      // Recalled by meaning when an embedding route answers (issue 1753), the withheld belief
      // still withheld; lexically, an unrelated question recalls nothing.
      expect(
        quiet.entries
          .filter((e) => e.source === "belief" || e.source === "episode")
          .map((e) => [e.source, e.rule, e.policyRule]),
      ).toEqual(
        configured
          ? []
          : [
              ["belief", "disclosure_withheld", "meal-beliefs"],
              ["episode", null, undefined],
            ],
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
      // A failed embedding is recorded even when the lexical search then finds nothing.
      expect(other.entries.map(({ source }) => source)).toEqual([
        "personality",
        ...(configured ? ["retrieval"] : []),
        "input",
        "retrieval",
        "retrieval",
      ]);
      expect(other.entries.some(({ rule }) => rule === "vector_unavailable")).toBe(configured);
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
    await withNativeWorldOwner(checkTurn, configured ? { embeddingGateway } : {});
  },
  90_000,
);
