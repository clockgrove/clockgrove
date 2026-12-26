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
  "f36116c30cabc56e97095a6c6c6244c2c534da617607734b5d01fe1fcf144362",
  // fixture/reference/rain-shelter-comfort
  "eb20b557e452a940068a8d11b6f55f7e4d4f0239adf1740ab8dfd6ad8b525fdf",
  // fixture/reference/food-decay-and-conservation
  "510fda4dfc9cab3cb6fe649d12752b0837af16d03c679602bb7d49e0be38e530",
  // fixture/reference/cedar-growth
  "655151fe4a180810654b84a58d00c53b71d55fe1c9a28594d0715210bcfc4527",
  // fixture/reference/birth-and-parentage
  "b8f71bf537041025a0f506afa7d1eccdcd355b7af415d665770d9a016b4dcfca",
  // fixture/reference/social-learning
  "b396eba642cc878cf3745ec6ad6d98938a78099cb11ca0617c1384f0cbd1ec23",
  // fixture/reference/death-and-successor
  "93a2bd133e9f41976457b4e0fd48f63f0cd0edbf4496588abfc8b0e69fbfea4e",
  // fixture/reference/months-fast-forward
  "fb657debd11b72ec0ef4416dbe9001c16d1c59b7484a22c2bc4c82f129209d91",
  // fixture/reference/differential-perception
  "408d214f2017ff1514af9a720d119f977b837e13354c34407f28d6a4ffda87fd",
  // fixture/neutral-conformance
  "785391af72eaa2483d6a2ac920ad05ae35d15d30a441982edd16b138a87ede8b",
  // mirror-room/mirror-room-traces
  "4dd5d7da800c98e11717fb687496641d508ad3f36cc19824c163ab5d85b1ab94",
  // playground/weathered-rock
  "b34060b67f165fee784eca75e53e4683c9d576d2896d76d3db381a740b24e374",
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
