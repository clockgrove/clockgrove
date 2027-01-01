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
  "2f1dae0ff626db0a88566e64a5b8270cbfa1867ef5cee9a9230162f1deda55e7",
  // fixture/reference/rain-shelter-comfort
  "cc474f5c9212e99a490732b04d7f09fb9427c5eabaf25772cc4e87da6c37180f",
  // fixture/reference/food-decay-and-conservation
  "4270a78fde6fcc5769c5109b61c4240bea3b9507590efc071a73f0a721306cc1",
  // fixture/reference/cedar-growth
  "b83a32282c808d29d85cdf3b2c91cced89411f78f556972fba11341e6c241e01",
  // fixture/reference/birth-and-parentage
  "051efed45b21ae612dc9ad9990f91e252e17ba7192ad7477fd604bdfea00cd21",
  // fixture/reference/social-learning
  "5e067cf13c6162a8971861f6a1b2f260ffde9528fb4cb4315cea88cb94f77269",
  // fixture/reference/death-and-successor
  "09c86dcb41281f1bc8fd022d4f76612e60e5dfb92e962bab0834c4d9a58c66c1",
  // fixture/reference/months-fast-forward
  "340dcb0ccb63b51d60240dfd7d1b6a8572b8257d9cdcecb73a36964116080d7b",
  // fixture/reference/differential-perception
  "a7896930fb4ec786271b74fe3bc19de892cb8c643b7acf1030c240cf94b41b59",
  // fixture/neutral-conformance
  "c17be4d921f8dc806ec54c266f4e4bf3035016b84cdc54c3a43bc9dbb37f1587",
  // mirror-room/mirror-room-traces
  "407b02054d153a4369f0ff8d4d689761c2978f896055208b31b904174ca28f0d",
  // playground/weathered-rock
  "6b569bcdd17b632fd412cac3c83b7eec1dbadf9ce4a453db0b307c6b0da6fb37",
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
