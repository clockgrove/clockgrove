// test-tier: 2
// test-seconds: 25
// test-claim: A preview actor reads an exact frozen report from the fork pack through the ordinary
//   conversation and can replay its citation
// test-reason: Owner decision, 2026-12-23: proven every night, not before each merge.

import { decodeConversationSession, decodeTalkReceipt } from "@clockgrove/contracts";
import {
  type PostgreSqlClient,
  PostgreSqlConversationStore,
  WebCryptoKeyring,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { applySqlFile, needsOwnDatabaseServer } from "../../../scripts/database/lib.mjs";
import { HyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import { composeResearch, researchArtifactStore } from "../src/research.js";
import { connectionString, withClient } from "./world-fixture.js";
import { forkAsFixtureMember } from "./world-owner/fork.js";
import {
  isNativeWorldOwnerChild,
  NATIVE_ARTIFACT_KEYRING,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { grantFixtureConversation } from "./world-owner/preview-conversation.js";

needsOwnDatabaseServer("creates the deployment research executor role");

const FILE = "apps/runtime/test/preview-captured-weather.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "runs a public preview turn with a captured weather report",
  async () => {
    const prior = process.env.NATIVE_RESEARCH_ORIGIN;
    // Enables the scripted research model, with no adapter endpoint or external service.
    process.env.NATIVE_RESEARCH_ORIGIN = "offline";
    try {
      await runNativeWorldOwnerProcess(FILE, "fixture/reference+preview-weather", {
        inheritOutput: true,
      });
    } finally {
      if (prior === undefined) delete process.env.NATIVE_RESEARCH_ORIGIN;
      else process.env.NATIVE_RESEARCH_ORIGIN = prior;
    }
  },
  240000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "reads pinned weather and fences preview input and captured results through the Hyperdrive database adapter",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      await owner.sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author','runtime:world-observe','runtime:world-inspect','runtime:world-operate'])),
      privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}'
      WHERE timeline_id='${owner.scope.timelineId}' AND principal_id='principal-runtime'`);
      const { branchTimelineId, manifest } = await forkAsFixtureMember(owner, "pinned-weather", {
        modelCallLimit: 8,
      });
      await grantFixtureConversation(owner, branchTimelineId);
      const post = (route: string, fields: object) =>
        owner.request(route, {
          version: 1,
          ...owner.scope,
          timelineId: branchTimelineId,
          ...fields,
        });
      const opened = await post("/v1/runtime/conversations/create", {
        actorId: "fixture.keeper",
      });
      expect(opened.status, JSON.stringify(opened.body)).toBe(200);
      const session = decodeConversationSession(opened.body);
      const { sessionId } = session;
      const read = async (messageId: string, observedAt: string, calls = 1) => {
        const input = {
          capturedWeather: {
            adapterId: "fixture.weather-capture",
            sourceId: "fixture.weather-mast",
            observedAt,
          },
        };
        const result = await post("/v1/runtime/talk", {
          sessionId,
          messageId,
          text: `fixture:research ${calls} inspect ${JSON.stringify(input)}`,
        });
        expect(result.status, JSON.stringify(result.body)).toBe(200);
        return decodeTalkReceipt(result.body).reply.text;
      };
      const observedAt = "2026-01-01T00:00:04.000Z";
      const answer = await read("declared-weather", observedAt);
      expect(answer).toContain("Fixture research simulated:");
      expect(answer).toContain('"rainIntensity":7200');
      expect(answer).toContain(manifest.pack.contentHash);
      expect(answer).toContain(observedAt);
      expect(answer).toMatch(/\[tool:tool:[a-f0-9]{64}\]/u);
      expect(await read("declared-weather", observedAt)).toBe(answer);
      expect(
        await owner.sql(`SELECT count(*) FROM clockgrove.run_steps
          WHERE session_id='${sessionId}' AND kind='tool_execution' AND tool='inspect' AND outcome_code='captured_preview_read'
          AND tool_evidence->>'status'='simulated' AND output_artifact_id IS NOT NULL AND cost_microusd=0`),
      ).toBe("1");
      const missing = await read("different-weather", "2026-01-01T00:00:05.000Z");
      expect(missing).toContain("capture_unavailable");
      expect(missing).not.toContain("7200");
      const repeated = await read("one-inspection-per-turn", observedAt, 2);
      expect(repeated).toContain("capture_unavailable");
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.run_steps WHERE session_id='${sessionId}' AND kind='tool_execution' AND outcome_code='captured_preview_read'`,
        ),
      ).toBe("2");
      expect(
        await owner.sql(
          `SELECT count(*) FROM clockgrove.effect_intents WHERE timeline_id='${branchTimelineId}'`,
        ),
      ).toBe("0");
      // Model the transaction-pooling boundary: session advisory locks are unsupported.
      let admissions = 0;
      const pooled = (db: HyperdrivePostgreSqlClient): PostgreSqlClient => {
        let transaction = false;
        return {
          query: async (sql, values) => {
            if (/pg_advisory_(?:lock|unlock)(?:_shared)?\(/u.test(sql))
              throw new Error("transaction pool refuses session advisory locks");
            if (sql.includes("clockgrove.admit_preview_activity(")) {
              expect(transaction).toBe(true);
              admissions++;
            }
            const result = await db.query(sql, values);
            if (sql === "BEGIN") transaction = true;
            if (sql === "COMMIT" || sql === "ROLLBACK") transaction = false;
            return result;
          },
        };
      };
      const connection = new HyperdrivePostgreSqlClient(
        connectionString(owner.fixture.environment),
      );
      const client = pooled(connection);
      const keyring = WebCryptoKeyring.fromJson(NATIVE_ARTIFACT_KEYRING);
      const artifacts = (db: PostgreSqlClient) => {
        const store = researchArtifactStore(db, keyring);
        return {
          get: store.get.bind(store),
          put: async (...args: Parameters<typeof store.put>) => {
            if (args[1].artifactId === "stopped-capture:result") {
              expect(
                (
                  await owner.request("/v1/runtime/previews/activity", {
                    version: 1,
                    ...owner.scope,
                    commandId: "stop-waiting-capture",
                    branchTimelineId,
                    stopped: true,
                  })
                ).status,
              ).toBe(200);
            }
            return store.put(...args);
          },
        };
      };
      try {
        const store = new PostgreSqlConversationStore(client, artifacts(client));
        const participant = {
          tenantId: session.scope.tenantId,
          principalId: session.participants[0]!.principalId,
          personaId: session.participants[0]!.personaId,
          privacyCeiling: { version: 1 as const, allowedCategories: ["conversation" as const] },
        };
        const accepted = await store.acceptTurn(participant, {
          scope: session.scope,
          sessionId,
          messageId: "waiting-capture-at-stop",
          text: "Inspect captured weather",
        });
        expect(admissions).toBe(3);
        let fiber = (await store.claimTurn(participant, accepted.fiber!, "preview-stop-proof", 1))!;
        fiber = (await store.assembleTurn(participant, fiber))!;
        fiber = (await store.advanceTurn(participant, fiber, "model_running"))!;
        fiber = (await store.answerTurn(participant, fiber, {
          text: "Inspect the pinned capture.",
          command: {
            capability: "inspect",
            input: {
              capturedWeather: {
                adapterId: "fixture.weather-capture",
                sourceId: "fixture.weather-mast",
                observedAt,
              },
            },
          },
        }))!;
        fiber = (await store.waitForTool(participant, fiber, {
          callId: "stopped-capture",
          effectId: "stopped-capture",
          capability: "inspect",
        }))!;
        const call = (await store.researchState(participant, fiber)).calls.at(-1)!;
        const { tools, environment, database } = owner.fixture;
        await owner.sql("CREATE ROLE clockgrove_research_executor NOLOGIN NOINHERIT");
        await applySqlFile(tools, environment, "scripts/database/research-grants.sql");
        const research = composeResearch({
          environment: "local",
          withClient: (operation) =>
            withClient(
              environment,
              async (db) => {
                await db.query("SET ROLE clockgrove_research_executor");
                return operation(pooled(db));
              },
              database,
              "clockgrove_admin",
            ),
          withRuntimeClient: (operation) =>
            withClient(environment, (db) => operation(pooled(db)), database),
          artifacts,
          network: {
            resolve: async () => {
              throw new Error("unexpected network");
            },
            request: async () => {
              throw new Error("unexpected network");
            },
          },
          adapter: {
            execute: async () => {
              throw new Error("unexpected adapter");
            },
          },
          publish: async () => {
            throw new Error("unexpected dispatch");
          },
          wake: async () => {},
        });
        const beforeCapture = admissions;
        const result = await research.executeTool(
          participant,
          fiber,
          (await store.commandProposal(participant, fiber))!,
          call,
        );
        expect(admissions - beforeCapture).toBe(2);
        expect(result).toMatchObject({
          status: "refused",
          code: "branch_stopped",
          costMicrousd: 0,
        });
        expect(
          await owner.sql(
            "SELECT count(*) FROM clockgrove.artifact_references WHERE artifact_id='stopped-capture:result'",
          ),
        ).toBe("0");
        expect(
          (
            await store.acceptTurn(participant, {
              scope: session.scope,
              sessionId,
              messageId: "waiting-capture-at-stop",
              text: "Inspect captured weather",
            })
          ).fiber?.messageId,
        ).toBe("waiting-capture-at-stop");
        await expect(
          store.acceptTurn(participant, {
            scope: session.scope,
            sessionId,
            messageId: "new-input-after-stop",
            text: "New input",
          }),
        ).rejects.toMatchObject({ code: "branch_stopped" });
        await store.completeTool(participant, fiber, { ...result!, status: "refused" });
        expect((await store.researchState(participant, fiber)).calls.at(-1)).toMatchObject({
          status: "refused",
          code: "branch_stopped",
          resultArtifactId: null,
        });
      } finally {
        await connection.close();
      }
    });
  },
  180000,
);
