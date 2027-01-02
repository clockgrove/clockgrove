// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 4.1
// test-claim: Observation, inspection and mutation stay separate authorities at the HTTP boundary
import { decodeCanonicalNode } from "@clockgrove/application";
import { decodeLivingScene } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  canonicalResponse,
  isNativeWorldOwnerChild,
  runNativeWorldOwnerProcess,
  withNativeWorldOwner,
} from "./world-owner/native-harness.js";

it.skipIf(isNativeWorldOwnerChild())(
  "owns the native observation authority proof",
  async () => {
    await runNativeWorldOwnerProcess(
      "apps/runtime/test/observer-authority.postgres.test.ts",
      "fixture",
    );
  },
  180_000,
);

it.skipIf(!isNativeWorldOwnerChild())(
  "separates observation, inspection and mutation at HTTP boundaries",
  async () => {
    await withNativeWorldOwner(async (owner) => {
      const scope = { version: 1, ...owner.scope };
      const refused = { status: 403, body: { error: "authorization_refused" } };
      const canonical =
        "SELECT jsonb_build_object('states',(SELECT jsonb_agg(to_jsonb(s) ORDER BY partition_id) FROM clockgrove.partition_states s),'events',(SELECT jsonb_agg(to_jsonb(e) ORDER BY event_id) FROM clockgrove.events e),'receipts',(SELECT jsonb_agg(to_jsonb(r) ORDER BY command_id) FROM clockgrove.command_receipts r),'schedules',(SELECT jsonb_agg(to_jsonb(q) ORDER BY schedule_id,idempotency_key) FROM clockgrove.partition_schedules q))::text";
      const before = await owner.sql(canonical);
      const commandId = await owner.sql(
        "SELECT command_id FROM clockgrove.events WHERE event_type='WorldReady'",
      );
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-observe']",
      );
      const scene = decodeLivingScene((await owner.request("/v1/runtime/scene", scope)).body);
      const objectId = scene.entities[0]?.objectId;
      const reads = [
        ["scene", scope],
        ["entity", { ...scope, objectId }],
        ["why", { ...scope, commandId }],
      ] as const;
      for (const grants of [
        ["runtime:world-observe"],
        ["runtime:world-inspect"],
        ["runtime:world-observe", "runtime:world-inspect"],
      ]) {
        await owner.sql(
          `UPDATE clockgrove.world_memberships SET grants=ARRAY[${grants.map((grant) => `'${grant}'`).join(",")}]`,
        );
        for (const [endpoint, input] of reads) {
          const response = await owner.request(`/v1/runtime/${endpoint}`, input);
          if (grants.length === 1 && grants[0] === "runtime:world-inspect")
            expect(response).toEqual(refused);
          else expect(response.status).toBe(200);
        }
        const inspected = await owner.request("/v1/runtime/causal-chain", {
          schemaVersion: 1,
          ...owner.scope,
          commandId,
        });
        if (grants[0] === "runtime:world-observe" && grants.length === 1) {
          expect(inspected).toEqual(refused);
          expect(
            await owner.request("/v1/runtime/runtime-state", { schemaVersion: 1, ...owner.scope }),
          ).toEqual(refused);
        } else {
          expect(inspected.status).toBe(200);
          expect(decodeCanonicalNode(canonicalResponse(inspected.body))).toMatchObject({
            receipt: { commandId, status: "committed" },
          });
        }
        if (grants.includes("runtime:world-observe")) {
          for (const action of ["repair-publication", "replay-message", "reconcile-publication"])
            expect(
              await owner.request("/v1/runtime/actions", {
                schemaVersion: 1,
                ...owner.scope,
                action,
                messageId: "unknown",
              }),
            ).toEqual(refused);
        }
      }
      // Issue 1237: runtime-state needs the operator_evidence ceiling as well as the inspect grant.
      const state = () =>
        owner.request("/v1/runtime/runtime-state", { schemaVersion: 1, ...owner.scope });
      const ceiling = (categories: readonly string[]) =>
        owner.sql(
          `UPDATE clockgrove.world_memberships SET privacy_ceiling='${JSON.stringify({ version: 1, allowedCategories: categories })}'`,
        );
      await owner.sql(
        "UPDATE clockgrove.world_memberships SET grants=ARRAY['runtime:world-inspect']",
      );
      await ceiling(["public_scene", "private_cognition", "conversation"]);
      expect(await state()).toEqual(refused);
      await ceiling(["operator_evidence"]);
      expect((await state()).status).toBe(200);
      expect(
        await owner.sql(
          "SELECT principal_id || '|' || subject || '|' || decision || '|' || reason_code FROM clockgrove.inspector_accesses WHERE decision='deny' ORDER BY access_id",
        ),
      ).toBe(
        "principal-runtime|causal-chain|deny|runtime-grant-missing\nprincipal-runtime|runtime-state|deny|runtime-grant-missing\nprincipal-runtime|causal-chain|deny|runtime-grant-missing\nprincipal-runtime|runtime-state|deny|authority-mismatch",
      );
      expect(await owner.sql(canonical)).toBe(before);
    });
  },
  110_000,
);
