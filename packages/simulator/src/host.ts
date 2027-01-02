import {
  asksHowKnown,
  type BrowserScope,
  isScriptedQuestion,
  isSpeech,
  MAX_CONVERSATION_TEXT_OCTETS,
  type ReplySource,
  scriptedConversationText,
} from "@clockgrove/contracts";
import { hearSubjects, scriptedConversationAnswer } from "@clockgrove/domain";
import { canonicalBytes } from "@clockgrove/kernel";
import { validateWorldPack } from "@clockgrove/world-pack-sdk";
import { bytesEqual } from "./canonical-decode.js";
import { createSimulatorPackPorts, type SimulatorPorts, seedGenesis } from "./genesis.js";
import type { ScenarioRun } from "./scenario/bundle.js";
import { scenarioContext } from "./scenario/context.js";
import {
  decodeScenario,
  MAIN_RUN,
  SCENARIO_KIND,
  SCENARIO_LIMITS,
  type ScenarioStep,
} from "./scenario/document.js";
import { createPlanExecution, type PlanSnapshot } from "./scenario/engine.js";
import { clonePlain, isRecord, refuse } from "./scenario/support.js";
import {
  type InMemorySceneObserver,
  type InMemorySceneSource,
  inMemorySceneProjection,
} from "./scene-projection.js";

export type InMemoryWorldSnapshot = PlanSnapshot;

/** A bounded, single-writer local simulation; snapshots include trusted local data. */
export interface InMemoryWorldHost extends InMemorySceneSource {
  step(input: unknown): Promise<void>;
  /** Model-free reply with optional caller-owned progress; retains no conversation transcript. */
  talk(input: {
    readonly actorId: string;
    readonly text: string;
    readonly messageCount?: number;
    /** Who speaks, by the ID the world knows them by. */
    readonly from?: string;
  }): Promise<{ readonly text: string; readonly sources?: readonly ReplySource[] }>;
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
  if (ports === null || ports === undefined || typeof ports.sha256 !== "function")
    refuse("MALFORMED_INPUT", "ports", "ports must provide sha256");
  let source: unknown;
  try {
    source = structuredClone(input.source);
    if (isRecord(source) && isRecord(source.resources))
      for (const [path, bytes] of Object.entries(source.resources))
        if (
          bytes instanceof Uint8Array &&
          typeof SharedArrayBuffer !== "undefined" &&
          bytes.buffer instanceof SharedArrayBuffer
        )
          source.resources[path] = new Uint8Array(bytes);
  } catch {
    return refuse("MALFORMED_INPUT", "input.source", "source must be cloneable pack data");
  }
  const suppliedScenario =
    input.scenario === undefined ? undefined : decodeScenario(input.scenario);
  const name = input.run ?? MAIN_RUN;
  let supplied: Uint8Array;
  try {
    supplied = canonicalBytes(input.genesis);
  } catch {
    return refuse("MALFORMED_INPUT", "input.genesis", "genesis must be a canonical bundle");
  }
  const seeded = await seedGenesis({ artifact: input.artifact, source }, ports);
  if (!seeded.ok) {
    if (seeded.defect) throw new Error("seeding failed with an internal defect");
    refuse(seeded.error.code, seeded.error.path, seeded.error.message);
  }
  const seed = seeded.value.bundle;
  if (!bytesEqual(supplied, seeded.value.bytes))
    refuse("GENESIS_MISMATCH", "input.genesis", "genesis differs from a fresh seeding");
  const scenario =
    suppliedScenario ??
    decodeScenario({
      kind: SCENARIO_KIND,
      schemaVersion: 1,
      name: "in-page",
      pack: { id: seed.artifact.packId, version: seed.artifact.version },
      steps: [],
    });
  if (scenario.pack.id !== seed.artifact.packId || scenario.pack.version !== seed.artifact.version)
    refuse("PACK_MISMATCH", "scenario.pack", "scenario names a different pack");
  const variantIndex = scenario.variants.findIndex((entry) => entry.name === name);
  const variant = scenario.variants[variantIndex];
  if (name !== MAIN_RUN && variant === undefined)
    refuse("INVALID_VARIANT", "input.run", "run must name main or a declared variant");
  const prepared = name === MAIN_RUN ? scenario.steps : variant!.steps;
  const validated = await validateWorldPack(source, createSimulatorPackPorts(ports));
  if (!validated.ok) refuse(validated.error.code, validated.error.path, validated.error.message);
  const planPath =
    name === MAIN_RUN ? "scenario.steps" : `scenario.variants[${variantIndex}].steps`;
  const context = scenarioContext(source, validated.value, seed, scenario, (bytes) =>
    ports.sha256(bytes),
  );
  const execution = createPlanExecution(context, name as string, planPath, prepared, {
    captureStepEvents: true,
    captureDisclosureEpisodes: true,
  });
  const submitted: unknown[] = [];
  let latest = await execution.snapshot();
  let observer: { scope: BrowserScope; listener: InMemorySceneObserver } | undefined;
  const endObservation = (reason: "completed" | "failed" = "failed") => {
    const previous = observer;
    observer = undefined;
    try {
      previous?.listener.ended(reason);
    } catch {}
  };
  const publish = () => {
    const current = observer;
    if (current === undefined) return;
    try {
      current.listener.projection(
        inMemorySceneProjection(
          current.scope,
          latest.state,
          { id: seed.artifact.packId, version: seed.artifact.version },
          validated.value.behaviorPolicy ?? undefined,
        ),
      );
    } catch {
      if (observer === current) endObservation();
    }
  };
  let busy = false;
  let terminal = false;
  const enter = () => {
    if (busy) throw new Error("world host is busy");
    if (terminal) throw new Error("world host is terminal");
    busy = true;
  };
  return {
    observe(scope, listener) {
      if (terminal) throw new Error("world host is terminal");
      if (observer !== undefined) throw new Error("world host already has a local scene observer");
      const copiedScope = { ...scope };
      if (!validated.value.spaces.some((space) => space.id === copiedScope.spaceId))
        throw new Error("scene space is not hosted by this world");
      const projection = inMemorySceneProjection(
        copiedScope,
        latest.state,
        { id: seed.artifact.packId, version: seed.artifact.version },
        validated.value.behaviorPolicy ?? undefined,
      );
      const current = { scope: copiedScope, listener };
      observer = current;
      try {
        listener.projection(projection);
      } catch {
        if (observer === current) observer = undefined;
        throw new Error("scene observer refused initial projection");
      }
      return () => {
        if (observer === current) observer = undefined;
      };
    },
    async talk(input) {
      enter();
      try {
        if (!isRecord(input)) refuse("MALFORMED_INPUT", "talk", "talk must be a record");
        for (const field of Object.keys(input))
          if (!["actorId", "text", "messageCount", "from"].includes(field))
            refuse("UNKNOWN_FIELD", `talk.${field}`, "unknown input field");
        if (
          typeof input.text !== "string" ||
          input.text.trim() === "" ||
          new TextEncoder().encode(input.text).length > MAX_CONVERSATION_TEXT_OCTETS
        )
          refuse("MALFORMED_INPUT", "talk.text", "text length out of range");
        const messageCount = input.messageCount === undefined ? 1 : input.messageCount;
        if (!Number.isSafeInteger(messageCount) || (messageCount as number) < 1)
          refuse(
            "MALFORMED_INPUT",
            "talk.messageCount",
            "messageCount must be a positive safe integer",
          );
        if (input.from !== undefined && (typeof input.from !== "string" || input.from === ""))
          refuse("MALFORMED_INPUT", "talk.from", "from must name who speaks");
        const actor = latest.state.entities.find((entity) => entity.objectId === input.actorId);
        if (actor?.conversationMode !== "cognitive" || actor.lifecycle?.status === "dead")
          refuse("INVALID_STEP", "talk.actorId", "talk names a living cognitive actor in the pack");
        const stance = await execution.stanceAnswer(actor.objectId, input.text, input.from);
        if (stance !== undefined) {
          latest = await execution.snapshot();
          return isSpeech(stance.text) ? stance : { text: "I don't know." };
        }
        const scripted = scriptedConversationAnswer(actor.scriptedConversationLines, input.text);
        if (scripted !== undefined && !isSpeech(scripted)) return { text: "I don't know." };
        if (scripted !== undefined)
          return await execution.scriptedQuestion(actor.objectId, input.text, input.from, scripted);
        const disclosure = context.disclosure?.actors.find(
          ({ actorId }) => actorId === actor.objectId,
        );
        if (
          disclosure !== undefined &&
          (isScriptedQuestion(input.text) || asksHowKnown(input.text))
        )
          return await execution.scriptedQuestion(actor.objectId, input.text, input.from);
        return {
          text: scriptedConversationText(
            messageCount as number,
            actor.personality?.communicationStyle,
          ),
        };
      } finally {
        busy = false;
      }
    },
    async step(raw) {
      enter();
      try {
        // Decoding the submitted prefix preserves retry references, unique keys and increasing time.
        const decoded = decodeScenario({
          kind: scenario.kind,
          schemaVersion: scenario.schemaVersion,
          name: scenario.name,
          pack: scenario.pack,
          steps: name === MAIN_RUN ? [...submitted, raw] : [],
          variants: scenario.variants.map((entry, index) => ({
            name: entry.name,
            steps: name !== MAIN_RUN && index === variantIndex ? [...submitted, raw] : [],
          })),
        });
        const at = `${planPath}[${submitted.length}]`;
        const candidate = clonePlain(raw);
        try {
          // The decoder bounds data depth; canonical comparison also rejects lossy plain copies.
          if (!bytesEqual(canonicalBytes(raw), canonicalBytes(candidate)))
            throw new TypeError("step copy changed canonical data");
        } catch {
          refuse("MALFORMED_INPUT", at, "step must retain canonical plain data");
        }
        const decodedSteps =
          name === MAIN_RUN ? decoded.steps : decoded.variants[variantIndex]!.steps;
        const step = decodedSteps[submitted.length]!;
        if (step.kind === "advance") {
          const currentTime = latest.state.simulationTime;
          if (step.to < currentTime)
            refuse(
              "INVALID_STEP",
              `${at}.to`,
              "advance target lies before the current simulation time",
            );
          if (
            step.mode === "live" &&
            step.stepMs !== null &&
            step.to - currentTime > step.stepMs * BigInt(SCENARIO_LIMITS.chunksPerAdvance)
          )
            refuse(
              "SCENARIO_BOUND_EXCEEDED",
              `${at}.stepMs`,
              `a live advance is at most ${SCENARIO_LIMITS.chunksPerAdvance} chunks`,
            );
        }
        const members = step.kind === "sequence" ? step.steps : [step];
        for (const [member, questionStep] of members.entries()) {
          if (questionStep.kind !== "ask") continue;
          const step = questionStep;
          const questionAt =
            members.length === 1 && decodedSteps[submitted.length]!.kind !== "sequence"
              ? at
              : `${at}.steps[${member}]`;
          const target = latest.state.entities.find((entity) => entity.objectId === step.actor);
          if (
            target?.conversationMode !== "interpreted" &&
            hearSubjects(validated.value.behaviorPolicy?.stances, step.actor, step.question) ===
              undefined &&
            (target?.conversationMode === "canonical" ||
              scriptedConversationAnswer(target?.scriptedConversationLines, step.question) ===
                undefined)
          ) {
            const at = questionAt;
            if (
              target?.conversationMode === "canonical" ||
              !context.cognition?.perception.actors.includes(step.actor)
            )
              refuse(
                "INVALID_STEP",
                `${at}.actor`,
                "a question names a cognitive actor or an interpreted surface in the pack",
              );
            const question = prepared
              .flatMap<ScenarioStep>((entry) => (entry.kind === "sequence" ? entry.steps : [entry]))
              .find(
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
          latest = await execution.snapshot();
        } catch (error) {
          terminal = true;
          endObservation();
          throw error;
        }
        submitted.push(candidate);
      } finally {
        busy = false;
      }
      publish();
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
        const run = await execution.finish();
        endObservation("completed");
        return run;
      } catch (error) {
        endObservation("failed");
        throw error;
      } finally {
        busy = false;
      }
    },
  };
}
