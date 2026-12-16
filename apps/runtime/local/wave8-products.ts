import assert from "node:assert/strict";
import path from "node:path";
import { type ScenarioReference, valueHash } from "../../../packages/simulator/cli/reference.js";
import { withHyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import { worldScope } from "./world-pack.js";

export async function qualificationTenants() {
  const packs = ["fixture/reference", "mirror-room", "playground"];
  const scopes = await Promise.all(
    packs.map((pack) => worldScope(path.resolve(import.meta.dirname, "../../../worlds", pack))),
  );
  return scopes.map(({ tenantId }) => tenantId);
}

/** Only the empty tenant scopes cross the Worker connection boundary. */
export async function withQualificationTenants<T>(
  connectionString: string,
  operation: () => Promise<T>,
) {
  const tenants = await qualificationTenants();
  return withHyperdrivePostgreSqlClient(connectionString, async (client) => {
    await client.query("BEGIN");
    await client.query(
      "INSERT INTO clockgrove.tenants (tenant_id, display_name) SELECT unnest($1::text[]), 'wave8-qualification'",
      [tenants],
    );
    await client.query(
      "INSERT INTO clockgrove.tenant_principals (tenant_id, principal_id) SELECT unnest($1::text[]), 'principal-wave8-qualification'",
      [tenants],
    );
    await client.query("COMMIT");
    try {
      return await operation();
    } finally {
      await client.query("BEGIN");
      const principals = await client.query(
        "DELETE FROM clockgrove.tenant_principals WHERE tenant_id = ANY($1::text[]) AND principal_id = 'principal-wave8-qualification' RETURNING tenant_id",
        [tenants],
      );
      assert.equal(principals.rows.length, tenants.length);
      const removed = await client.query(
        "DELETE FROM clockgrove.tenants WHERE tenant_id = ANY($1::text[]) AND display_name = 'wave8-qualification' RETURNING tenant_id",
        [tenants],
      );
      assert.equal(removed.rows.length, tenants.length);
      await client.query("COMMIT");
    }
  });
}

export function journalEvidence(reference: ScenarioReference, plans: unknown) {
  assert(Array.isArray(plans) && plans.length === reference.runs.length && plans.length > 0);
  return reference.runs.map(({ name, finalStateHash, parity }, index) => {
    assert(parity);
    const { kernelCalls, receipts } = plans[index] as { kernelCalls: number; receipts: number };
    assert(Number.isSafeInteger(kernelCalls) && kernelCalls > 0);
    // The pure simulator refuses an exact retry. The Journal returns the stored receipt.
    const steps = parity.steps.map((step) =>
      step.retryConflict === true
        ? {
            identity: step.identity,
            retryConflict: false,
            outcome: valueHash({ status: "stored", calls: 0, events: 0 }),
          }
        : step,
    );
    assert.equal(receipts, kernelCalls + parity.steps.filter((step) => step.retryConflict).length);
    const { events, randomState, schedules } = parity;
    assert.deepEqual(plans[index], {
      name,
      kernelCalls,
      receipts,
      finalStateHash,
      events,
      randomState,
      schedules,
      stepsHash: valueHash(steps),
    });
    return { name, kernelCalls, receipts, finalStateHash, events };
  });
}
