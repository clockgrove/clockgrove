import { canonicalBytes } from "@clockgrove/application";
import type { PostgreSqlClient } from "@clockgrove/persistence";
import { sha256Hex } from "@clockgrove/persistence";
import { createSimulatorPackPorts, referencedBundle, runScenario } from "@clockgrove/simulator";
import { buildWorldPack, decodeResource } from "@clockgrove/world-pack-sdk";
import { journalScenario } from "./qualification-products.js";

// Pin the complete input before decoding it. The runner supplies the exact UTF-8 manifest,
// path-sorted resources and scenario from this revision, keeping them out of the Worker bundle.
export const QUALIFICATION_INPUTS: ReadonlySet<string> = new Set([
  // fixture/reference/favorite-snack-house
  "bf77e564673ab863bc549d3086b4bb396b11b5d88e0d44b679d16dd8a5d4638f",
  // fixture/reference/rain-shelter-comfort
  "7b7d30aa8be5c94cce86e93af9caf7044dc8fbcb47ee0c21a9a9f0f6d734e202",
  // fixture/reference/food-decay-and-conservation
  "649f98a9f40b01f7d49c1a4e8bb8054ab0f7b68adec2abde948abda1f6fa26bc",
  // fixture/reference/cedar-growth
  "5317442a78df299aa8ea5c204e4825d8d953ce70ed093e78d195f57cb76a3099",
  // fixture/reference/birth-and-parentage
  "0af3b138b10a60844f96bfe1afcedefd65b8b195b5b714e6d94dfe29c29e588f",
  // fixture/reference/social-learning
  "02a8b8ac0b94e21e7425771d62c3e1282e74059ee21303107b056140839a8d03",
  // fixture/reference/death-and-successor
  "c448891b8262542d289cc54d52ec24146ff9fefd98551115fb2e435d0ab8addc",
  // fixture/reference/months-fast-forward
  "1f91c615d01150f7ecabc56f3665fb2261905b8ee23a62054b79aa418ad8811b",
  // fixture/reference/differential-perception
  "ad7b9258936600730b9cb0cd91d3e49245812351e3fcffcc56629fa641990514",
  // fixture/neutral-conformance
  "e236b842075df3f6d721ed2c1e7e5f977955def5f2f03a02cf723c7e955a572e",
  // mirror-room/mirror-room-traces
  "7e46ebcaa1c0fae1bc1dc20abf97bea668b876274ea8bc367c3637692cfc3cd7",
  // playground/weathered-rock
  "20280c746d65f1d7f45b52e06956d0a8f6629e95417e8b6389738d8f2db86c15",
]);

export async function qualifyScenario(
  request: Request,
  client: PostgreSqlClient,
  liveTenant: string,
) {
  const { input, journal } = (await request.json()) as { input?: unknown; journal?: unknown };
  const encoder = new TextEncoder();
  if (
    typeof input !== "string" ||
    !QUALIFICATION_INPUTS.has(await sha256Hex(encoder.encode(input)))
  ) {
    throw new Error("Unrecognized qualification scenario");
  }
  const { manifest, resources, scenario } = JSON.parse(input) as {
    manifest: string;
    resources: Record<string, string>;
    scenario: string;
  };
  const source = {
    manifest: decodeResource(encoder.encode(manifest), "manifest.json"),
    resources: Object.fromEntries(
      Object.entries(resources).map(([path, text]) => [path, encoder.encode(text)]),
    ),
    dependencyArtifacts: [],
  };
  const ports = { sha256: sha256Hex };
  const built = await buildWorldPack(source, createSimulatorPackPorts(ports));
  if (!built.ok) throw new Error("Invalid qualification pack");
  const plan = {
    source,
    artifact: built.value.artifact,
    scenario: decodeResource(encoder.encode(scenario), "scenario.json"),
  };
  const replay = await runScenario(plan, ports);
  if (!replay.ok) throw new Error("Scenario refused");
  const { bundle } = replay.value;
  if (!bundle.replayVerified || !bundle.assertions.every(({ passed }) => passed))
    throw new Error("Scenario mismatch");
  return {
    ...(journal === true
      ? {
          plans: await journalScenario(client, plan, liveTenant),
        }
      : {}),
    scenario: bundle.scenario.name,
    assertions: bundle.assertions.length,
    // The hash the scenario's committed reference records.
    sha256: await sha256Hex(canonicalBytes(referencedBundle(bundle))),
  };
}
