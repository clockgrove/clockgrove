import { join } from "node:path";
import { decodeCanonicalNode } from "@clockgrove/application";
import { decodePerceptionRecorded } from "@clockgrove/contracts";
import { sha256Hex } from "@clockgrove/kernel";
import { runScenario } from "@clockgrove/simulator";
import { expect } from "vitest";
import { REPO_ROOT } from "../../../../packages/simulator/cli/repo.js";
import { scenarioDocument } from "../journal-parity.js";
import type { NativeWorldOwner } from "./native-harness.js";
import { NativeDriver, nativeScenarioParity, reportNativeParity } from "./native-parity.js";

// A source row must exist before its absent observers can prove anything. Read the real public
// events and actor-owned receipts by their journal identities, including the denied companion.
async function checkDifferentialReceipts(owner: NativeWorldOwner, policy: "pack" | "scenario") {
  await owner.withSqlClient(async (client) => {
    const { tenantId, worldId, timelineId, spaceId } = owner.scope;
    const scope = [tenantId, worldId, timelineId];
    const events = await client.query(
      `SELECT event_id, event_type, simulation_time, payload->'kernelEvent' AS event
         FROM clockgrove.events
        WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3 AND space_id=$4
          AND event_type IN ('object.created','resource.consumed') ORDER BY partition_sequence`,
      [...scope, spaceId],
    );
    const sources = events.rows as readonly Record<string, unknown>[];
    expect(sources.map((row) => row.event_type)).toEqual(["object.created", "resource.consumed"]);
    for (const event of sources) {
      const arrival = event.event_type === "object.created";
      expect(decodeCanonicalNode(event.event)).toMatchObject({
        payload: arrival
          ? { object: { objectId: "fixture.visitor" } }
          : { consumerId: "fixture.keeper", objectId: "fixture.trash-can" },
      });
      const perceptions = await client.query(
        `SELECT actor_id, privacy_class, payload FROM clockgrove.cognitive_events
          WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
            AND event_type='PerceptionRecorded' AND payload->>'sourceEventId'=$4
          ORDER BY actor_id`,
        [...scope, event.event_id],
      );
      const rows = perceptions.rows as readonly Record<string, unknown>[];
      const actors = ["fixture.dependent", "fixture.keeper"];
      if (policy === "pack") actors.unshift("fixture.companion");
      expect(rows.map((row) => row.actor_id)).toEqual(actors);
      const seen = { simulationTime: Number(event.simulation_time), spaceId, regionIds: [] };
      const full = arrival
        ? { ...seen, targetId: "fixture.visitor" }
        : { ...seen, actorId: "fixture.keeper", targetId: "fixture.trash-can" };
      for (const row of rows) {
        const p = decodePerceptionRecorded(row.payload);
        expect(row.privacy_class).toBe("private_cognition");
        expect(p.provenance.ownerActorId).toBe(row.actor_id);
        expect(p.sourceEventType).toBe(event.event_type);
        expect(p.reasonCode).toBe(
          row.actor_id === "fixture.keeper" && !arrival ? "event-actor" : "space-contents",
        );
        const reduced = row.actor_id === "fixture.dependent";
        expect(p.detailLevel).toBe(reduced ? "reduced" : "full");
        expect(p.perceived).toEqual(reduced ? seen : full);
      }
      if (policy === "scenario") {
        const denied = await client.query(
          `SELECT actor_id FROM clockgrove.cognitive_events
            WHERE tenant_id=$1 AND world_id=$2 AND timeline_id=$3
              AND actor_id='fixture.companion' AND payload->>'sourceEventId'=$4`,
          [...scope, event.event_id],
        );
        expect(denied.rows).toEqual([]);
      }
    }
  });
}

// Install the scenario's declared audience policy in this separate native fixture. Preserve the
// ordinary pack's own cognition and committed golden in the canonical test.
export async function runDifferentialObserverPolicy(
  owner: NativeWorldOwner,
  policy: "pack" | "scenario",
) {
  if (policy === "pack") {
    const runs = await nativeScenarioParity(owner, "differential-perception", {
      rules: true,
      publicCommandReads: ["main"],
    });
    expect(runs.map((r) => r.run)).toEqual(["main"]);
    expect(reportNativeParity(runs)).toEqual([]);
    expect(runs[0]?.learned?.actual).toContain("candidates=");
    expect(runs[0]?.firings?.actual).toContain('"disposition":"committed"');
    await checkDifferentialReceipts(owner, "pack");
    return;
  }
  const { document } = await scenarioDocument(
    join(REPO_ROOT, "worlds/fixture/reference/scenarios/differential-perception.json"),
  );
  const result = await runScenario(
    { artifact: owner.world.artifact, source: owner.world.source, scenario: document },
    {
      sha256: async (bytes) => sha256Hex(bytes),
      driver: () => new NativeDriver(owner, Promise.resolve(), true),
    },
  );
  if (!result.ok)
    throw new Error(
      `native differential audience scenario refused: ${result.error.code} ${result.error.path}`,
    );
  expect(result.value.bundle.assertions.filter((assertion) => !assertion.passed)).toEqual([]);
  await checkDifferentialReceipts(owner, "scenario");
}
