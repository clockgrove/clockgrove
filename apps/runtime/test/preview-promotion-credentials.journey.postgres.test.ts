// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 8
// test-claim: Promotion refuses preview installation and model credential references and preview
//   approvals with denial audits before live writes or provider I/O; credential-free promotion
//   commits.
import { createHash } from "node:crypto";
import { McpCredentialVault, type McpSealedCredential } from "@clockgrove/application";
import { PostgreSqlEffectApprovals } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { commitPhysicalPromotion } from "../src/transfer-promotion.js";
import { withClient } from "./world-fixture.js";
import {
  authoringBranches,
  authoringFixture,
  authoringIntent,
  rainSeed,
} from "./world-owner/authoring.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";
import { confirmPromotion, promotionCase, promotionCreator } from "./world-owner/promotion-case.js";

it("refuses preview credentials in promoted intent, answers and confirmation with an audit and no live writes or provider requests", () => {
  const requests: string[] = [];
  return runNativeWorldOwnerJourney(
    "fixture/reference",
    async (owner) => {
      await withClient(owner.fixture.environment, async (db) => {
        const initial = await authoringFixture(owner, "credential-promotion");
        const { author, scope, common, catalog } = initial;
        const creator = promotionCreator(author);
        const branches = authoringBranches(db);
        const intent = authoringIntent(
          common,
          "credential-free",
          ["world.author.resources"],
          [rainSeed(2500)],
        );
        const promotion = promotionCase(
          db,
          branches,
          creator,
          scope,
          intent,
          catalog,
          "credential-free-promotion",
        );
        expect(await promotion.apply(author)).toMatchObject({ status: "ready" });
        const display = await promotion.review();
        if (!("operationsHash" in display))
          throw new Error("expected credential-free promotion display");
        const live = initial.cut.manifest.parentTimelineId;
        const liveRows = () =>
          owner.sql(`SELECT
        (SELECT count(*) FROM clockgrove.events WHERE timeline_id='${live}')||'|'||
        (SELECT count(*) FROM clockgrove.command_receipts WHERE target_address->>'timelineId'='${live}')`);
        const before = await liveRows();
        const credentialScope = {
          ...scope,
          installationId: "preview-installation",
          ownerPrincipalId: author.principalId,
        };
        const sealed = new Map<string, McpSealedCredential>();
        const key = await crypto.subtle.importKey(
          "raw",
          new Uint8Array(32).fill(7),
          "AES-GCM",
          false,
          ["encrypt", "decrypt"],
        );
        const vault = new McpCredentialVault(
          {
            read: async (reference) => sealed.get(reference),
            fence: async (reference) => sealed.get(reference),
            compareAndSwap: async (reference, revision, value) => {
              if ((sealed.get(reference)?.revision ?? null) !== revision) return false;
              sealed.set(reference, value);
              return true;
            },
          },
          "fixture",
          new Map([["fixture", key]]),
        );
        const reference = await vault.store(credentialScope, "fixture-only-preview-token");
        await owner.withSqlClient(async (admin) => {
          const envelope = sealed.get(reference)!;
          await admin.query(
            `INSERT INTO clockgrove_mcp.credentials
            (reference,tenant_id,world_id,timeline_id,installation_id,owner_principal_id,revision,state,envelope)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
            [
              reference,
              scope.tenantId,
              scope.worldId,
              scope.timelineId,
              credentialScope.installationId,
              author.principalId,
              envelope.revision,
              envelope.state,
              JSON.stringify(envelope),
            ],
          );
        });
        const approvalId = "preview-granted-approval";
        await owner.withSqlClient(async (admin) => {
          const approvals = new PostgreSqlEffectApprovals(admin);
          const address = { ...scope, approvalId };
          await approvals.request({
            ...address,
            effectId: "preview-effect",
            principalId: author.principalId,
            approverPrincipalId: author.principalId,
            argumentsHash: "a".repeat(64),
            effectHash: "b".repeat(64),
            argumentsArtifactId: null,
          });
          // Production already refuses preview approval issuance. A privileged fixture models a
          // hostile/preexisting grant to prove the separate promotion boundary without granting
          // previews any new execution authority. Restore the guard before this transaction ends.
          await admin.query("BEGIN");
          try {
            await admin.query(
              "ALTER TABLE clockgrove.effect_approvals DISABLE TRIGGER effect_approval_guard",
            );
            await admin.query(
              "UPDATE clockgrove.effect_approvals SET state='approved',decision='approved',decided_by=$1,decided_at=clock_timestamp() WHERE tenant_id=$2 AND world_id=$3 AND timeline_id=$4 AND approval_id=$5",
              [author.principalId, scope.tenantId, scope.worldId, scope.timelineId, approvalId],
            );
            await admin.query(
              `INSERT INTO clockgrove.effect_approvals
              (tenant_id,world_id,timeline_id,space_id,approval_id,effect_id,principal_id,approver_principal_id,arguments_hash,effect_hash,expiry_seconds,created_at,expires_at,state,decision,decided_by,decided_at)
              SELECT tenant_id,world_id,$1,space_id,approval_id,effect_id,principal_id,approver_principal_id,arguments_hash,effect_hash,expiry_seconds,
                created_at-interval '1 hour',expires_at-interval '1 hour','approved',decision,decided_by,decided_at-interval '1 hour'
              FROM clockgrove.effect_approvals WHERE approval_id=$2 AND timeline_id=$3`,
              [live, approvalId, scope.timelineId],
            );
            await admin.query(
              "ALTER TABLE clockgrove.effect_approvals ENABLE TRIGGER effect_approval_guard",
            );
            await admin.query("COMMIT");
          } catch (error) {
            await admin.query("ROLLBACK");
            throw error;
          }
          expect(await approvals.read(address)).toMatchObject({ state: "approved" });
        });
        // Model credentials use the production route's environment-name convention. This trusted
        // fixture grants a preview-only binding; no provider credential is resolved or transmitted.
        const auditCounts = new Map<string, number>();
        const bindings = [
          {
            subject: "installation-credential",
            item: { credential: { scope: credentialScope, reference } },
          },
          {
            subject: "installation-credential",
            item: { credential: { scope: { ...credentialScope, timelineId: live }, reference } },
          },
          {
            subject: "model-provider-credential",
            item: {
              scope,
              route: {
                provider: "fixture",
                model: "fixture-model",
                credential: "FIXTURE_PREVIEW_MODEL_KEY",
              },
            },
          },
          // Submitted scope cannot relabel a canonical preview approval as live.
          {
            subject: "effect-approval",
            item: { scope: { ...scope, timelineId: live }, approvalId },
          },
        ];
        for (const { subject, item } of bindings) {
          for (const location of ["changeset", "answers", "confirmation"]) {
            const count = (auditCounts.get(subject) ?? 0) + 1;
            auditCounts.set(subject, count);
            const id = `${subject}-${location}-${count}`;
            const source =
              location === "changeset"
                ? { ...intent, operations: [{ ...intent.operations[0], ...item }] }
                : intent;
            const answers =
              location === "answers"
                ? [{ questionId: "fixture", choice: "apply_proposed" as const, ...item }]
                : [];
            const confirmation = {
              ...confirmPromotion(display.operationsHash),
              ...(location === "confirmation" ? item : {}),
            };
            await expect(
              commitPhysicalPromotion(
                db,
                branches,
                creator,
                scope,
                source,
                catalog,
                id,
                answers,
                confirmation,
              ),
            ).rejects.toMatchObject({ code: "preview_credential_denied" });
            expect(await liveRows()).toBe(before);
            expect(requests).toEqual([]);
            expect(
              await owner.sql(`SELECT count(*) FROM clockgrove.inspector_accesses
            WHERE timeline_id='${scope.timelineId}' AND principal_id='${author.principalId}' AND subject='${subject}'
              AND decision='deny' AND reason_code='preview_credential_denied'`),
            ).toBe(String(count));
            if (subject === "installation-credential") {
              const digest = (value: string) => createHash("sha256").update(value).digest("hex");
              expect(
                await owner.sql(`SELECT count(*) FROM clockgrove.preview_installation_denials
              WHERE timeline_id='${scope.timelineId}' AND principal_id='${author.principalId}'
                AND encode(installation_digest,'hex')='${digest(credentialScope.installationId)}'
                AND encode(operation_digest,'hex')='${digest(id)}' AND decision='preview_credential_denied'`),
              ).toBe("1");
            }
          }
        }
        expect(
          await owner.sql(
            `SELECT count(*) FROM clockgrove.preview_model_binding_denials WHERE timeline_id='${scope.timelineId}'`,
          ),
        ).toBe("0");
        const liveCredentialScope = { ...credentialScope, timelineId: live };
        const liveReference = await vault.store(liveCredentialScope, "fixture-only-live-token");
        const committed = await commitPhysicalPromotion(
          db,
          branches,
          creator,
          scope,
          intent,
          catalog,
          "credential-free-promotion",
          [],
          {
            ...confirmPromotion(display.operationsHash),
            ...{
              liveCredential: { scope: liveCredentialScope, reference: liveReference },
              liveModel: {
                scope: { ...scope, timelineId: live },
                credential: "FIXTURE_LIVE_MODEL_KEY",
              },
            },
          },
        );
        expect(committed).toMatchObject({ status: "committed" });
        expect(await liveRows()).not.toBe(before);
        expect(requests).toEqual([]);
      });
    },
    {
      modelRoutes: false,
      embeddingGateway: (request) => {
        requests.push(request.url);
        return new Response(null, { status: 503 });
      },
    },
  );
}, 120_000);
