import { decodeRecordedWhy } from "@clockgrove/contracts";
import { expect } from "vitest";
import { captureNorthStarRain } from "../../../../tests/e2e/north-star/captured-rain.js";
import { advanceCommand } from "../world-fixture.js";
import type { NativeWorldOwner } from "./native-harness.js";

export async function northStarRainDecision(owner: NativeWorldOwner) {
  const captured = await captureNorthStarRain(owner);
  const before = JSON.parse(
    await owner.sql(
      "SELECT json_build_object('revision',revision::text,'time',simulation_time::text)::text FROM clockgrove.partition_states",
    ),
  );
  const command = advanceCommand(
    owner.world,
    "north-star-rain-decision",
    BigInt(before.time) + 120000n,
    null,
    { maxInputs: 1024, maxEvents: 4096 },
  );
  const receipt = await owner.submit(command);
  expect(receipt.status, JSON.stringify(receipt.body)).toBe(200);
  const why = await owner.request("/v1/runtime/why", {
    version: 1,
    ...owner.scope,
    commandId: command.commandId,
  });
  expect(why.status, JSON.stringify(why.body)).toBe(200);
  const view = decodeRecordedWhy(why.body);
  const keeper = view.traces.drafts.filter((draft) => draft.objectId === "fixture.keeper");
  expect(keeper.length).toBeGreaterThan(0);
  for (const draft of keeper) {
    expect(BigInt(draft.inputRevision)).toBeGreaterThanOrEqual(BigInt(before.revision));
    expect(draft.candidates.length).toBeGreaterThan(0);
    for (const candidate of draft.candidates) {
      expect(candidate.features).toContainEqual({ name: "rain", value: "9000" });
    }
  }
  const weather = JSON.parse(
    await owner.sql(
      "SELECT coalesce(json_agg(event_id ORDER BY journal_position),'[]'::json)::text FROM clockgrove.events WHERE event_type IN ('weather.changed','weather.transitioned')",
    ),
  );
  expect(weather).toEqual([captured.weatherEventId]);
  return { captured, decisionCommandId: command.commandId, decisions: keeper };
}
