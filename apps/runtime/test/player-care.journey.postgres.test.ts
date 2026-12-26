// test-tier: 0
// test-seconds: 10
// test-claim: The world owner confirms a fatal step only against the affected player's stored warning.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCanonicalNode } from "@clockgrove/application";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { privateWorld } from "./private-world-fixture.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("binds a fatal command to a persisted warning and rechecks the body", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(join(tmpdir(), "player-care-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const source = await buildVisitorWorldSource();
  const path = "policies/behavior.json";
  const behavior = decodeResource(source.resources[path]!, path) as Json;
  // Two resident intervals suffice to cross urgent thirst and exhaust full health.
  Object.assign(behavior.policy.wellbeing, { urgentThirst: 50, healthLossPerInterval: 10000 });
  source.resources[path] = encodeResource(behavior);
  source.manifest.policies.find((entry: Json) => entry.path === path).sha256 = await sha256Hex(
    source.resources[path],
  );
  await writePack(
    directory,
    await editVisitorPolicy(source, (policy) => ({
      ...policy,
      playerNeeds: {},
      steppedOutBody: "out",
      game: { ...policy.game, harm: true },
    })),
  );
  await runNativeWorldOwnerJourney(directory, async (town) => {
    const { command } = await privateWorld(town, town.scope);
    await command("visitor.join", {});
    const denied = await command(
      "visitor.care",
      { action: { kind: "lasting", agree: ["harm"] } },
      undefined,
      409,
    );
    expect(decodeCanonicalNode(denied.body)).toMatchObject({
      value: { refusal: { code: "no-consent" } },
      events: [],
    });
    await command("visitor.care", { action: { kind: "step-out" } });
    await command("visitor.care", { action: { kind: "return" } });
    await command("world.advance", {
      targetTime: town.world.birth.state.simulationTime + 120000n,
      maxInputs: 64,
      maxEvents: 256,
    });
    const action = { kind: "fatal", agree: ["harm", "fatal"] };
    const warning = await command("visitor.care", { action }, undefined, 409);
    expect(decodeCanonicalNode(warning.body)).toMatchObject({
      value: { refusal: { code: "confirmation-required" } },
      events: [],
    });
    const confirmed = await command("visitor.care", {
      action,
      confirmCommandId: warning.commandId,
    });
    expect(decodeCanonicalNode(confirmed.body)).toMatchObject({
      events: [{ type: "visitor.care", payload: { action, confirmCommandId: warning.commandId } }],
    });
    await command("visitor.leave", {}, undefined, 409);
  });
});
