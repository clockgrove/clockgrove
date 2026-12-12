import { canonicalBytes } from "@clockgrove/kernel";
import { validateWorldPack } from "@clockgrove/world-pack-sdk";
import { bytesEqual } from "./canonical-decode.js";
import { createSimulatorPackPorts, type SimulatorPorts, seedGenesis } from "./genesis.js";
import type { ScenarioRun } from "./scenario/bundle.js";
import { scenarioContext } from "./scenario/context.js";
import { decodeScenario, MAIN_RUN, SCENARIO_KIND } from "./scenario/document.js";
import { createPlanExecution, type PlanSnapshot } from "./scenario/engine.js";
import { clonePlain, isRecord, refuse } from "./scenario/support.js";

export type InMemoryWorldSnapshot = PlanSnapshot;

/** A bounded, single-writer local simulation; snapshots include trusted local data. */
export interface InMemoryWorldHost {
  step(input: unknown): Promise<void>;
  snapshot(): Promise<InMemoryWorldSnapshot>;
  finish(): Promise<ScenarioRun>;
}

/**
 * Builds a host from an artifact, source and seedGenesis bundle. Optional scenario metadata and run
 * select deterministic IDs, policies and prepared questions, without executing any steps.
 * Malformed inputs reject with a refusal carrying code, path and message.
 */
export async function createInMemoryWorldHost(
  input: unknown,
  ports: SimulatorPorts,
): Promise<InMemoryWorldHost> {
  if (!isRecord(input)) refuse("MALFORMED_INPUT", "input", "input must be a record");
  for (const field of Object.keys(input))
    if (!["artifact", "source", "genesis", "scenario", "run"].includes(field))
      refuse("UNKNOWN_FIELD", `input.${field}`, "unknown input field");
  for (const field of ["artifact", "source", "genesis"])
    if (!Object.hasOwn(input, field)) refuse("MISSING_FIELD", `input.${field}`, "missing field");
  if (!isRecord(ports) || typeof ports.sha256 !== "function")
    refuse("MALFORMED_INPUT", "ports", "ports must provide sha256");
  const seeded = await seedGenesis({ artifact: input.artifact, source: input.source }, ports);
  if (!seeded.ok) {
    if (seeded.defect) throw new Error("seeding failed with an internal defect");
    refuse(seeded.error.code, seeded.error.path, seeded.error.message);
  }
  const seed = seeded.value.bundle;
  let supplied: Uint8Array;
  try {
    supplied = canonicalBytes(input.genesis);
  } catch {
    return refuse("MALFORMED_INPUT", "input.genesis", "genesis must be a canonical bundle");
  }
  if (!bytesEqual(supplied, seeded.value.bytes))
    refuse("GENESIS_MISMATCH", "input.genesis", "genesis differs from a fresh seeding");
  const rawScenario = clonePlain(
    input.scenario ?? {
      kind: SCENARIO_KIND,
      schemaVersion: 1,
      name: "in-page",
      pack: { id: seed.artifact.packId, version: seed.artifact.version },
      steps: [],
    },
  );
  const scenario = decodeScenario(rawScenario);
  if (scenario.pack.id !== seed.artifact.packId || scenario.pack.version !== seed.artifact.version)
    refuse("PACK_MISMATCH", "scenario.pack", "scenario names a different pack");
  const name = input.run ?? MAIN_RUN;
  const variant = scenario.variants.find((entry) => entry.name === name);
  if (name !== MAIN_RUN && variant === undefined)
    refuse("INVALID_VARIANT", "input.run", "run must name main or a declared variant");
  const prepared = name === MAIN_RUN ? scenario.steps : variant!.steps;
  const validated = await validateWorldPack(input.source, createSimulatorPackPorts(ports));
  if (!validated.ok) refuse(validated.error.code, validated.error.path, validated.error.message);
  const context = scenarioContext(input.source, validated.value, seed, scenario, ports.sha256);
  const execution = createPlanExecution(context, name as string, "scenario.steps", prepared);
  const submitted: unknown[] = [];
  let busy = false;
  let terminal = false;
  const enter = () => {
    if (terminal) throw new Error("world host is terminal");
    if (busy) throw new Error("world host is busy");
    busy = true;
  };
  return {
    async step(raw) {
      enter();
      try {
        const candidate = clonePlain(raw);
        // Decoding the submitted prefix preserves retry references, unique keys and increasing time.
        const decoded = decodeScenario({
          kind: scenario.kind,
          schemaVersion: scenario.schemaVersion,
          name: scenario.name,
          pack: scenario.pack,
          steps: [...submitted, candidate],
        });
        const step = decoded.steps[submitted.length]!;
        if (step.kind === "ask") {
          const target = (await execution.snapshot()).state.entities.find(
            (entity) => entity.objectId === step.actor,
          );
          if (target?.conversationMode !== "interpreted") {
            const at = `scenario.steps[${submitted.length}]`;
            if (
              target?.conversationMode === "canonical" ||
              !context.cognition?.perception.actors.includes(step.actor)
            )
              refuse(
                "INVALID_STEP",
                `${at}.actor`,
                "a question names a cognitive actor or an interpreted surface in the pack",
              );
            const question = prepared.find(
              (entry) =>
                entry.kind === "ask" && entry.key === step.key && entry.actor === step.actor,
            );
            if (question?.kind !== "ask")
              refuse(
                "INVALID_STEP",
                `${at}.key`,
                "a cognitive question must be prepared in the scenario",
              );
            if (question.question !== step.question)
              refuse(
                "INVALID_STEP",
                `${at}.question`,
                "question differs from the prepared question",
              );
          }
        }
        try {
          await execution.step(step);
        } catch (error) {
          terminal = true;
          throw error;
        }
        submitted.push(candidate);
      } finally {
        busy = false;
      }
    },
    async snapshot() {
      enter();
      try {
        return await execution.snapshot();
      } finally {
        busy = false;
      }
    },
    async finish() {
      enter();
      terminal = true;
      try {
        return await execution.finish();
      } finally {
        busy = false;
      }
    },
  };
}
