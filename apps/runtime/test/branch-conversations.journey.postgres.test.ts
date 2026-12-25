// test-tier: 2
// test-seconds: 24
// test-claim: An active fork opens and resumes an isolated private conversation with a branch actor
//   through HTTP
// test-reason: Exercises the real fork, authorized session routes, PostgreSQL and local actor owner
//   together.

import { decodeCanonicalNode } from "@clockgrove/application";
import {
  decodeConversationList,
  decodeConversationSession,
  decodeConversationTranscript,
  decodeOpaqueId,
  decodeTalkReceipt,
} from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  PostgreSqlBranchTimelines,
  PostgreSqlGovernedDelivery,
  PostgreSqlUsageReader,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { advanceCommand } from "./world-fixture.js";
import { fixtureArchiveAgeSql } from "./world-owner/archive-age.js";
import { fixtureForkAuthor, forkAsFixtureMember } from "./world-owner/fork.js";
import {
  canonicalResponse,
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";
import { grantFixtureConversation } from "./world-owner/preview-conversation.js";

const FILE = "apps/runtime/test/branch-conversations.journey.postgres.test.ts";
it.skipIf(isNativeWorldOwnerChild())(
  "opens private branch conversations through the public runtime",
  () => runNativeWorldOwnerProcess(FILE, "fixture/reference"),
  240_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "keeps a resumed branch conversation, messages and runs on the active fork",
  async () => {
    await withNativeWorldOwner(
      async (owner) => {
        const live = owner.scope.timelineId;
        await owner.sql(`UPDATE clockgrove.world_memberships
      SET grants=ARRAY(SELECT DISTINCT unnest(grants || ARRAY['runtime:world-author','runtime:world-observe','runtime:world-inspect','runtime:world-operate'])),
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","private_cognition","conversation","operator_evidence"]}'
      WHERE principal_id='principal-runtime' AND timeline_id='${live}'`);
        const otherSpace =
          await owner.sql(`WITH inserted AS (INSERT INTO clockgrove.world_memberships
          (tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
          SELECT p.tenant_id,p.world_id,p.timeline_id,p.space_id,m.principal_id,'cost-inspector:'||p.space_id,
            m.persona_id,m.roles,ARRAY['runtime:world-inspect'],m.privacy_ceiling,now()
          FROM clockgrove.timeline_partitions p JOIN clockgrove.world_memberships m USING(tenant_id,world_id,timeline_id)
          WHERE m.principal_id='principal-runtime' AND m.space_id='${owner.scope.spaceId}'
            AND p.space_id<>m.space_id RETURNING space_id) SELECT min(space_id) FROM inserted`);
        const forkSession = () =>
          forkAsFixtureMember(owner, "branch-session", { modelCallLimit: 2 });
        const { branchTimelineId: branch, manifest } = await forkSession();
        const post = (timelineId: string, route: string, fields: object = {}) =>
          owner.request(route, { version: 1, ...owner.scope, timelineId, ...fields });
        const create = (tl: string, threadId = "same-thread") =>
          post(tl, "/v1/runtime/conversations/create", {
            actorId: "fixture.keeper",
            channel: "fake",
            threadId,
          });
        const opened = async (tl: string) => {
          const result = await create(tl);
          expect(result.status, JSON.stringify(result.body)).toBe(200);
          return decodeConversationSession(result.body);
        };
        const talk = async (
          tl: string,
          sessionId: string,
          text: string,
          messageId = "same-input",
        ) => {
          const result = await post(tl, "/v1/runtime/talk", {
            sessionId,
            messageId,
            text,
          });
          expect(
            result.status,
            JSON.stringify({ timelineId: tl, sessionId, messageId, result: result.body }),
          ).toBe(200);
          return decodeTalkReceipt(result.body);
        };
        const list = async (tl: string) =>
          decodeConversationList(
            (await post(tl, "/v1/runtime/conversations/list")).body,
          ).sessions.map((s) => s.sessionId);
        const messages = async (tl: string, sessionId: string) =>
          decodeConversationTranscript(
            (await post(tl, "/v1/runtime/conversations/read", { sessionId })).body,
          ).messages.map((m) => m.text);
        const original = await opened(live);
        await talk(live, original.sessionId, "fixture:breaker live conversation");
        expect((await create(branch)).status).toBe(403);
        // Private participation is explicitly committed on the branch. Physical observation alone
        // gives no access to a private branch conversation.
        await grantFixtureConversation(owner, branch);
        expect(
          await owner.sql(
            `SELECT count(*) FROM clockgrove.timeline_partitions WHERE timeline_id='${branch}'`,
          ),
        ).toBe("0");
        const session = await opened(branch);
        expect(session.scope.timelineId).toBe(branch);
        expect(session.sessionId).not.toBe(original.sessionId);
        expect((await opened(branch)).sessionId).toBe(session.sessionId);
        const first = await talk(branch, session.sessionId, "fixture:breaker branch conversation");
        expect(first.reply.text).toBe("Hello from the breaker route.");
        await owner.replace(true);
        expect(
          (await talk(branch, session.sessionId, "fixture:breaker branch conversation")).reply,
        ).toEqual(first.reply);
        await talk(
          branch,
          (await opened(branch)).sessionId,
          "fixture:breaker after resume",
          "next-input",
        );
        expect(await list(branch)).toEqual([session.sessionId]);
        expect(await list(live)).toEqual([original.sessionId]);
        expect((await messages(branch, session.sessionId))[0]).toBe(
          "fixture:breaker branch conversation",
        );
        expect((await messages(live, original.sessionId))[0]).toBe(
          "fixture:breaker live conversation",
        );
        const runs = (tl: string, id: string) =>
          owner.sql(
            `SELECT count(*) FROM clockgrove.agent_runs WHERE timeline_id='${tl}' AND session_id='${id}'`,
          );
        expect(await runs(branch, session.sessionId)).toBe("2");
        expect(
          await owner.sql(
            `SELECT model_calls_admitted FROM clockgrove.timelines WHERE timeline_id='${branch}'`,
          ),
        ).toBe("2");
        // The branch membership still grants inspection in the Talk space after live revocation.
        const costs = () =>
          post(branch, "/v1/runtime/model-costs/query", {
            spaceId: otherSpace,
            fromMs: 0,
            toMs: 8_640_000_000_000_000,
            groupBy: "world",
          });
        const allowed = await costs();
        expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
        const changeInspection = (expression: string) =>
          owner.sql(`UPDATE clockgrove.world_memberships SET grants=${expression}
            WHERE timeline_id='${live}' AND space_id='${owner.scope.spaceId}' AND principal_id='principal-runtime'`);
        await changeInspection("array_remove(grants,'runtime:world-inspect')");
        expect((await costs()).status).toBe(403);
        await changeInspection("array_append(grants,'runtime:world-inspect')");
        expect(await runs(live, session.sessionId)).toBe("0");
        expect(await runs(live, original.sessionId)).toBe("1");
        expect(await runs(branch, original.sessionId)).toBe("0");
        expect(
          (await post(live, "/v1/runtime/conversations/read", { sessionId: session.sessionId }))
            .status,
        ).toBe(404);
        const { branchTimelineId: sibling } = await forkAsFixtureMember(owner, "session-sibling", {
          modelCallLimit: 1,
        });
        await grantFixtureConversation(owner, sibling);
        const neighbor = await opened(sibling);
        await talk(sibling, neighbor.sessionId, "fixture:breaker sibling");
        const unchanged = async () => [
          await messages(live, original.sessionId),
          await messages(sibling, neighbor.sessionId),
          await owner.sql(`SELECT jsonb_agg(to_jsonb(a) ORDER BY artifact_id) FROM clockgrove.artifact_references a
            WHERE timeline_id IN ('${live}','${sibling}')`),
        ];
        const survivorState = await unchanged();
        await owner.withSqlClient(async (client) => {
          const timelines = new PostgreSqlBranchTimelines(client, {
            artifacts: new PostgreSqlArtifactStore(client),
            decodeResource,
          });
          const author = constructTrustedExecutionContext({
            ...fixtureForkAuthor(owner, "session-retention"),
            grants: ["runtime:world-author", "runtime:world-inspect"],
          });
          const partitionId = decodeOpaqueId(
            await owner.sql(
              `SELECT partition_id FROM clockgrove.timeline_partitions WHERE timeline_id='${branch}' LIMIT 1`,
            ),
            "PartitionId",
          );
          const scope = { ...session.scope, partitionId };
          const evidenceReader = {
            tenantId: session.scope.tenantId,
            principalId: session.participants[0]!.principalId,
            privacyCeiling: {
              version: 1,
              allowedCategories: ["conversation", "operator_evidence"],
            },
          } as const;
          let hour = 1;
          const delivery = new PostgreSqlGovernedDelivery(
            client,
            () => new Date(Date.UTC(2026, 11, 1, hour)),
          );
          const consent = await delivery.configureConsent(evidenceReader, session, {
            enabled: true,
            timezone: "UTC",
            quietHours: { startMinute: 0, endMinute: 120 },
            budgetLimit: 5,
          });
          const key = await owner.sql(
            `SELECT dedupe_key FROM clockgrove.deliveries WHERE timeline_id='${branch}' ORDER BY dedupe_key LIMIT 1`,
          );
          const receipt = await delivery.replay(evidenceReader, session, key);
          if (!receipt) throw new Error("expected the branch delivery");
          expect(receipt.sink).toBe("preview");
          const delayed = (
            await delivery.request(evidenceReader, {
              ...receipt.request,
              reason: { kind: "event", id: "retention-fixture" },
              consentVersion: consent.version,
              quietHoursBehavior: "delay",
              dedupeKey: "held",
              budgetReservation: { id: "held", units: 1 },
            })
          ).receipt;
          expect(delayed.status).toBe("delayed");
          const command = advanceCommand(
            owner.world,
            "retention-decision",
            BigInt(manifest.partitionHeads[0]!.simulationTime) + 21_600_000n,
            null,
          );
          const submitPhysical = () =>
            owner.submit(
              { ...command, target: { ...command.target, timelineId: branch } },
              { timelineId: branch },
            );
          const elapsed = await submitPhysical();
          expect(elapsed.status, JSON.stringify(elapsed.body)).toBe(200);
          const decision = { commandId: command.commandId };
          const savedCommand = () =>
            owner.sql(`SELECT to_jsonb(r) FROM clockgrove.command_receipts r
            WHERE tenant_id='${session.scope.tenantId}' AND command_id='${command.commandId}'`);
          const accepted = await savedCommand();
          const why = () => post(branch, "/v1/runtime/why", decision);
          const recorded = await why();
          expect(recorded).toMatchObject({ status: 200, body: { commandId: command.commandId } });
          const usage = () =>
            new PostgreSqlUsageReader(client).query(evidenceReader, {
              version: 1,
              scope: session.scope,
              limit: 100,
            });
          const evidence = async () => {
            const result: string[] = [];
            for (const table of [
              "conversation_sessions",
              "agent_runs",
              "artifact_references",
              "deliveries",
              "delivery_consent",
              "delivery_sink_receipts",
              "usage_events",
            ]) {
              const rows = await owner.sql(
                `SELECT jsonb_agg(to_jsonb(r) ORDER BY to_jsonb(r)) FROM clockgrove.${table} r WHERE timeline_id='${branch}'`,
              );
              expect(JSON.parse(rows).length, table).toBeGreaterThan(0);
              result.push(rows);
            }
            return result;
          };
          const inboxRoute = "/v1/runtime/deliveries/preview-inbox";
          const inboxFields = {
            actorId: session.actorId,
            sessionId: session.sessionId,
            after: null,
          };
          const inbox = await post(branch, inboxRoute, inboxFields);
          expect(inbox).toMatchObject({
            status: 200,
            body: { receipts: expect.arrayContaining([receipt]) },
          });
          const admitted = () =>
            owner.sql(
              `SELECT model_calls_admitted FROM clockgrove.timelines WHERE timeline_id='${branch}'`,
            );
          expect(await admitted()).toBe("2");
          const control = (stopped: boolean) =>
            post(live, "/v1/runtime/previews/activity", {
              commandId: stopped ? "pause-private-work" : "resume-private-work",
              branchTimelineId: branch,
              stopped,
            });
          const newRequest = {
            ...delayed.request,
            dedupeKey: "after-stop",
            budgetReservation: { id: "after-stop", units: 1 },
          };
          const queue = await delivery.request(evidenceReader, {
            ...delayed.request,
            dedupeKey: "queued-before-stop",
            budgetReservation: { id: "queued-before-stop", units: 1 },
          });
          expect(queue.receipt.status).toBe("delayed");
          const retryTalk = () =>
            talk(branch, session.sessionId, "fixture:breaker branch conversation");
          const priorTalk = await retryTalk();
          const beforeStop = await evidence();
          expect((await control(true)).status).toBe(200);
          hour = 12;
          expect(await create(branch, "new-private-thread")).toMatchObject({
            status: 409,
            body: { error: "branch_stopped" },
          });
          expect((await opened(branch)).sessionId).toBe(session.sessionId);
          expect(await retryTalk()).toEqual(priorTalk);
          const newMessage = {
            sessionId: session.sessionId,
            messageId: "paused-message",
            text: "fixture:breaker after pause",
          };
          expect(await post(branch, "/v1/runtime/talk", newMessage)).toMatchObject({
            status: 409,
            body: { error: "branch_stopped" },
          });
          expect(await delivery.request(evidenceReader, receipt.request)).toEqual({
            disposition: "deduplicated",
            receipt,
          });
          await expect(delivery.request(evidenceReader, newRequest)).rejects.toMatchObject({
            code: "branch_stopped",
          });
          expect(await delivery.resume(evidenceReader, session, "held")).toEqual(delayed);
          expect(await post(branch, inboxRoute, inboxFields)).toEqual(inbox);
          expect(await evidence()).toEqual(beforeStop);
          expect((await create(live, "live-while-preview-stopped")).status).toBe(200);
          expect((await control(false)).status).toBe(200);
          // This branch's two model calls were already spent. The input can be accepted again,
          // and its normal budget outcome now belongs to the recorded turn.
          const resumedMessage = await post(branch, "/v1/runtime/talk", newMessage);
          expect(resumedMessage.status).toBe(200);
          expect(decodeTalkReceipt(resumedMessage.body).reply.serviceOutcome).toBe(
            "model_unavailable",
          );
          expect((await create(branch, "new-private-thread")).status).toBe(200);
          expect(
            await delivery.resume(evidenceReader, session, "queued-before-stop"),
          ).toMatchObject({
            status: "approved",
            sink: "preview",
          });
          expect((await delivery.request(evidenceReader, newRequest)).receipt).toMatchObject({
            status: "approved",
            sink: "preview",
          });
          const billing = await usage();
          expect(billing.events.some((e) => e.sessionId === session.sessionId)).toBe(true);
          const held = await evidence();
          await timelines.archive(author, branch);
          await owner.sql(`BEGIN; ${fixtureArchiveAgeSql(branch, "6 days 23 hours")} COMMIT`);
          expect(await timelines.retireNextArchived()).toBe(false);
          expect((await timelines.verifyReplay(author, scope, "exact")).verified).toBe(true);
          expect((await post(branch, "/v1/runtime/world-readiness")).status).toBe(200);
          expect((await why()).body).toEqual(recorded.body);
          expect((await submitPhysical()).body).toEqual(elapsed.body);
          // Physical advances record causal Why, but do not produce private routine-read rows.
          // The dedicated private inspector still admits the member until retirement.
          const privateRead = { ...decision, draftIndex: 0 };
          expect(await post(branch, "/v1/runtime/decision-cognition", privateRead)).toMatchObject({
            status: 404,
            body: { error: "decision_not_found" },
          });
          expect((await forkSession()).branchTimelineId).toBe(branch);
          await owner.sql(`BEGIN; ${fixtureArchiveAgeSql(branch, "7 days 1 minute")} COMMIT`);
          expect(await timelines.retireNextArchived()).toBe(true);
          expect(await timelines.retireNextArchived()).toBe(false);
          expect(await usage()).toEqual(billing);
          expect(await delivery.replay(evidenceReader, session, key)).toEqual(receipt);
          expect(await delivery.request(evidenceReader, receipt.request)).toEqual({
            disposition: "deduplicated",
            receipt,
          });
          hour = 12;
          expect(await delivery.resume(evidenceReader, session, "held")).toEqual(delayed);
          await expect(
            delivery.request(evidenceReader, {
              ...delayed.request,
              dedupeKey: "new",
              budgetReservation: { id: "new", units: 1 },
            }),
          ).rejects.toMatchObject({ code: "delivery_target_invalid" });
          expect(await evidence()).toEqual(held);
          expect(await admitted()).toBe("2");
          const denied = await submitPhysical();
          expect(denied.status).toBe(403);
          expect(decodeCanonicalNode(canonicalResponse(denied.body))).toMatchObject({
            outcome: "rejected",
            events: [],
            value: { status: "denied", reasonCode: "world-participation-absent" },
          });
          expect(await savedCommand()).toBe(accepted);
          await expect(timelines.verifyReplay(author, scope, "exact")).rejects.toMatchObject({
            code: "timeline_missing",
          });
          await expect(forkSession()).rejects.toMatchObject({
            code: "timeline_missing",
          });
          for (const [route, fields] of [
            ["/v1/runtime/world-readiness", {}],
            ["/v1/runtime/scene", {}],
            ["/v1/runtime/decision-cognition", privateRead],
            ["/v1/runtime/why", decision],
            [inboxRoute, inboxFields],
            ["/v1/runtime/conversations/list", {}],
            ["/v1/runtime/conversations/read", { sessionId: session.sessionId }],
            [
              "/v1/runtime/talk",
              {
                sessionId: session.sessionId,
                messageId: "same-input",
                text: "fixture:breaker branch conversation",
              },
            ],
          ] as const)
            expect((await post(branch, route, fields)).status, route).toBe(403);
        });
        expect(await unchanged()).toEqual(survivorState);
        expect((await create(branch)).status).toBe(403);
        expect(
          (
            await post(branch, "/v1/runtime/talk", {
              sessionId: session.sessionId,
              messageId: "after",
              text: "Hello.",
            })
          ).status,
        ).toBe(403);
      },
      { modelRoutes: false },
    );
  },
  240_000,
);
