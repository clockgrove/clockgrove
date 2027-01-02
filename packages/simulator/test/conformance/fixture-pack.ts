import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { encodeResource } from "@clockgrove/world-pack-sdk";
import { authorManifest } from "../../cli/manifest.js";
import { referenceBytes, scenarioReference } from "../../cli/reference.js";
import { runScenario } from "../../src/scenario/index.js";
import type { Json } from "../fixtures/lamp-hall.js";
import { advance, hall, ports, SECTION_EPOCH, scenario } from "../scenario/harness.js";

export type GoldenMode = "match" | "mismatch" | "missing";

export interface FixturePackOptions {
  readonly golden?: GoldenMode;
  /** Adds an assertion that cannot hold. */
  readonly failingAssertion?: boolean;
  /** Leaves out the rules, the capability and the conversational object. */
  readonly bare?: boolean;
  /**
   * Adds `sec.crate-twin`, a copy of `sec.crate` that ties it exactly, and a `declared-ambiguity`
   * decision point on that tie with the utility top pick as its fallback.
   */
  readonly decisionPoint?: boolean;
  /** Assertions appended to the scenario's own. */
  readonly assertions?: readonly Json[];
  /** Records totals in place of the full lists. */
  readonly summarised?: boolean;
}

export const FIXTURE_SCENARIO = "hall-day";

/** The scenario document committed by the fixture pack. */
export function fixtureScenario(options: FixturePackOptions = {}): Json {
  return scenario({
    ...(options.summarised === true && { recording: "summarised" }),
    assertions: [
      { kind: "eventCount", id: "count-holds", run: "main", operator: "gte", value: 0 },
      ...(options.failingAssertion === true
        ? [
            {
              kind: "eventCount",
              id: "count-cannot-hold",
              run: "main",
              eventType: "no.such.event",
              operator: "gt",
              value: 0,
            },
          ]
        : []),
      ...(options.assertions ?? []),
    ],
  });
}

/**
 * Writes the section-hall simulator fixture, extended with a rule pair and a stationary
 * `embodied-dialogue` object, as a pack directory in the documented layout under `root/<name>`.
 */
export async function writeFixturePack(
  root: string,
  name: string,
  options: FixturePackOptions = {},
): Promise<string> {
  const { source, artifact } = await hall({
    rules: options.bare !== true,
    edit: ({ docs, manifest }) => {
      if (options.bare !== true) {
        (manifest.capabilities as Json[]).push({
          id: "sec.talk",
          version: 1,
          kind: "embodied-dialogue",
          commands: [{ type: "world.weather.set", version: 2 }],
        });
        (docs["actors/shed.json"] as Json).capabilities = [{ id: "sec.talk", version: 1 }];
      }
      if (options.decisionPoint === true) {
        docs["actors/crate-twin.json"] = {
          ...structuredClone(docs["actors/crate.json"] as Json),
          id: "sec.crate-twin",
        };
        (manifest.actors as Json[]).push({
          id: "sec.crate-twin",
          version: 1,
          path: "actors/crate-twin.json",
        });
        const utility = ((docs["policies/behavior.json"] as Json).policy as Json).utility as Json;
        utility.ambiguity = {
          schemaVersion: 2,
          conditions: [{ kind: "score-margin", maxMarginBp: 0 }],
        };
        utility.decisionPoints = {
          schemaVersion: 1,
          points: [
            {
              id: "hall.tie",
              trigger: { kind: "declared-ambiguity" },
              candidates: "kernel-valid",
              signatureScope: "actor",
              marginBuckets: { noneMax: 0n, smallMax: 1n },
              features: ["hunger"],
              modelAlias: "hall.decider",
              confidenceThreshold: 5500,
              budget: { maxCalls: 8, maxMicrousd: 1000 },
              fallback: "utility-top-pick",
            },
          ],
        };
      }
    },
  });
  const directory = join(root, name);
  const put = async (relative: string, bytes: Uint8Array): Promise<void> => {
    const path = join(directory, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes);
  };
  await put("manifest.json", authorManifest(source.manifest));
  for (const [path, bytes] of Object.entries(source.resources))
    await put(`resources/${path}`, bytes);
  await put("README.md", new TextEncoder().encode(`# ${name}\n`));
  const document = fixtureScenario(options);
  await put(`scenarios/${FIXTURE_SCENARIO}.json`, encodeResource(document));

  const mode = options.golden ?? "match";
  if (mode !== "missing") {
    const goldenDocument =
      mode === "match"
        ? document
        : { ...document, steps: [advance("span", SECTION_EPOCH + 120000n, "live", 60000n)] };
    const result = await runScenario({ artifact, source, scenario: goldenDocument }, ports);
    if (!result.ok) throw new Error(`fixture scenario refused: ${JSON.stringify(result.error)}`);
    await put(
      `goldens/${FIXTURE_SCENARIO}.json`,
      referenceBytes(scenarioReference(result.value.bytes)),
    );
  }
  return directory;
}
