import { decodeOpaqueId, type ObjectId, type SimTimeMs, type SpaceId } from "@clockgrove/contracts";
import { z } from "zod";
import type { ThingWant } from "../belief-acts.js";
import { decimal, fail, integer, list, object, text, version } from "../decode.js";
import { EnvironmentValidationError } from "../environment/environment.js";
import { note, refuse, together } from "../faults.js";
import type { WorldSection } from "../section.js";
import { MAX_SIM_TIME, validateOwnedPart } from "../state-checks.js";
import {
  AMBIGUITY_DECLARATION_VERSION,
  type AmbiguityCondition,
  type AmbiguityDeclaration,
  type DecisionPointDeclaration,
  type DecisionPointsDeclaration,
  type RoutineRepertoire,
  type ScriptedCognitionState,
  type UtilityPolicy,
  validateScriptedCognition,
  validateUtilityPolicy,
} from "../utility/utility.js";
import { validateWorkPolicy, type WorkPolicy } from "../work.js";

declare module "../section.js" {
  interface WorldSections {
    utility: {
      policy: "utility";
      state: "scriptedCognition";
      thing: "errand" | "workSites";
    };
  }
}
declare module "../world.js" {
  interface WorldEntity {
    /** Work in progress survives relocation and a change of immediate activity. */
    readonly errand?: {
      readonly kind: string;
      readonly good?: string;
      readonly quantity?: number;
      readonly returnTo?: string;
      readonly bought?: true;
      readonly loadId?: string;
    };
    /** Last local observation of each relevant source. No remote stock counts. */
    readonly workSites?: readonly {
      readonly objectId: ObjectId;
      readonly spaceId: SpaceId;
      readonly emptyAt?: SimTimeMs;
    }[];
  }
  interface WorldBehaviorPolicy {
    /** Optional, versioned and allowed only with `wellbeing`; absent keeps the canonical encoding. */
    readonly utility?: UtilityPolicy;
  }
  interface WorldState {
    /** Present only with a `utility` policy; scripted beliefs and memories. */
    readonly scriptedCognition?: ScriptedCognitionState;
  }
}

const name = z.string().min(1);
const errand = z
  .strictObject({
    kind: name,
    loadId: name.optional(),
    good: name.optional(),
    quantity: z.number().int().positive().optional(),
    returnTo: name.optional(),
    bought: z.literal(true).optional(),
  })
  .refine(
    (row) =>
      (row.quantity === undefined) === (row.good === undefined) &&
      (!row.bought || row.returnTo !== undefined),
  );
const sites = z
  .array(
    z.strictObject({
      objectId: name,
      spaceId: name,
      emptyAt: z.bigint().min(0n).max(MAX_SIM_TIME).optional(),
    }),
  )
  .refine((rows) => new Set(rows.map((row) => row.objectId)).size === rows.length);

export const utilitySection: WorldSection<"utility"> = {
  id: "utility",
  thing: {
    errand: { check: (thing) => validateOwnedPart(thing.errand, errand.parse) },
    workSites: { check: (thing) => validateOwnedPart(thing.workSites, sites.parse) },
  },
  policy: {
    utility: {
      order: 150,
      check(policy, _, unread) {
        together<void>((attempt) => {
          attempt(() => validateUtilityPolicy(policy.utility, policy.wellbeing));
          const jitter = policy.utility!.repertoire?.timingJitterMs;
          if (typeof jitter === "bigint" && policy.decisionIntervalMs + jitter > MAX_SIM_TIME)
            note(
              attempt,
              new EnvironmentValidationError(
                "policy.utility.repertoire.timingJitterMs",
                "decision interval plus timing jitter exceeds simulation-time range",
              ),
            );
          if (Object.hasOwn(policy.utility!, "work"))
            validateWorkPolicy(policy.utility!.work, policy, unread);
        });
      },
      decode: utilityPolicy,
    },
  },
  agrees: {
    order: 170,
    check(policy, _, unread) {
      const familySafety = policy.utility?.familySafety;
      if (!familySafety?.some((group) => group.dependentStages !== undefined)) return;
      const { lifecycle } = policy;
      if (lifecycle === undefined)
        throw new EnvironmentValidationError(
          "policy.utility.familySafety",
          "family safety requires lifecycle",
        );
      if (unread.has("lifecycle")) return;
      const stages = new Set(
        lifecycle.kinds.flatMap((kind) => kind.stages.map((stage) => stage.name)),
      );
      refuse(
        familySafety.flatMap((group, index) =>
          (group.dependentStages ?? []).flatMap((stage, i) =>
            stages.has(stage)
              ? []
              : [
                  new EnvironmentValidationError(
                    `policy.utility.familySafety[${index}].dependentStages[${i}]`,
                    "unknown lifecycle stage",
                  ),
                ],
          ),
        ),
      );
    },
  },
  state: {
    scriptedCognition: {
      order: 170,
      private: true,
      check: (state) => validateOwnedPart(state.scriptedCognition, validateScriptedCognition),
      decode: scriptedCognitionState,
    },
  },
};

function utilityPolicy(input: unknown, path: string): UtilityPolicy {
  const raw = object(
    input,
    [
      "schemaVersion",
      "scorer",
      "scorerVersion",
      "expectationWeight",
      "travelWeight",
      "unitsPerSecond",
      "perceptionRange",
      "biteQuantity",
    ],
    path,
    [
      "ambiguity",
      "decisionPoints",
      "repertoire",
      "familySafety",
      "scaleExpectationByNeed",
      "wants",
      "work",
    ],
  );
  version(raw, path);
  if (raw.scaleExpectationByNeed !== undefined && typeof raw.scaleExpectationByNeed !== "boolean")
    fail(`${path}.scaleExpectationByNeed`, "expected a boolean");
  if (raw.scorer !== "clockgrove.routine-utility") fail(`${path}.scorer`, "unsupported scorer");
  if (raw.scorerVersion !== 1) fail(`${path}.scorerVersion`, "unsupported scorer version");
  return {
    schemaVersion: 1,
    scorer: "clockgrove.routine-utility",
    scorerVersion: 1,
    expectationWeight: integer(raw.expectationWeight, `${path}.expectationWeight`),
    ...(raw.scaleExpectationByNeed === undefined
      ? {}
      : { scaleExpectationByNeed: raw.scaleExpectationByNeed }),
    travelWeight: integer(raw.travelWeight, `${path}.travelWeight`),
    unitsPerSecond: decimal(raw.unitsPerSecond, `${path}.unitsPerSecond`),
    perceptionRange: decimal(raw.perceptionRange, `${path}.perceptionRange`),
    biteQuantity: integer(raw.biteQuantity, `${path}.biteQuantity`),
    ...(raw.familySafety === undefined
      ? {}
      : { familySafety: familySafety(raw.familySafety, `${path}.familySafety`) }),
    ...(raw.wants === undefined ? {} : { wants: list(raw.wants, `${path}.wants`, thingWant) }),
    ...(raw.work === undefined ? {} : { work: workPolicy(raw.work, `${path}.work`) }),
    ...(raw.repertoire === undefined
      ? {}
      : { repertoire: routineRepertoire(raw.repertoire, `${path}.repertoire`) }),
    ...(raw.ambiguity === undefined
      ? {}
      : { ambiguity: ambiguityDeclaration(raw.ambiguity, `${path}.ambiguity`) }),
    ...(raw.decisionPoints === undefined
      ? {}
      : {
          decisionPoints: decisionPointsDeclaration(raw.decisionPoints, `${path}.decisionPoints`),
        }),
  };
}

/** Reads the durations and times of day; `validateWorkPolicy` checks everything else. */
function workPolicy(input: unknown, path: string): WorkPolicy {
  const raw = input as Record<string, unknown>;
  if (raw === null || typeof raw !== "object") fail(path, "expected an object");
  const span = (value: unknown, at: string) => {
    const entry = object(value, ["startMs", "endMs"], at);
    return {
      startMs: decimal(entry.startMs, `${at}.startMs`),
      endMs: decimal(entry.endMs, `${at}.endMs`),
    };
  };
  return {
    ...raw,
    ...(raw.hours === undefined ? {} : { hours: span(raw.hours, `${path}.hours`) }),
    ...(Array.isArray(raw.kinds) && {
      kinds: raw.kinds.map((kind, index) =>
        kind?.hours === undefined
          ? kind
          : { ...kind, hours: span(kind.hours, `${path}.kinds[${index}].hours`) },
      ),
    }),
    turnMs: decimal(raw.turnMs, `${path}.turnMs`),
    restMs: decimal(raw.restMs, `${path}.restMs`),
    ...(raw.market === undefined ? {} : { market: span(raw.market, `${path}.market`) }),
  } as WorkPolicy;
}

function familySafety(input: unknown, path: string): NonNullable<UtilityPolicy["familySafety"]> {
  return list(input, path, (item, at) => {
    if (!item || typeof item !== "object" || Array.isArray(item))
      return fail(at, "expected safety declaration");
    const raw = item as Record<string, unknown>;
    return {
      ...raw,
      ...(raw.maxParentDistance === undefined
        ? {}
        : { maxParentDistance: decimal(raw.maxParentDistance, `${at}.maxParentDistance`) }),
    } as NonNullable<UtilityPolicy["familySafety"]>[number];
  });
}

function thingWant(input: unknown, path: string): ThingWant {
  const raw = object(input, ["actorId", "thingId", "want", "weight"], path, ["placeId"]);
  return {
    actorId: decodeOpaqueId(raw.actorId, "ObjectId", `${path}.actorId`),
    thingId: decodeOpaqueId(raw.thingId, "ObjectId", `${path}.thingId`),
    want: text(raw.want, `${path}.want`) as ThingWant["want"],
    ...(raw.placeId === undefined
      ? {}
      : { placeId: decodeOpaqueId(raw.placeId, "ObjectId", `${path}.placeId`) }),
    weight: integer(raw.weight, `${path}.weight`),
  };
}

function routineRepertoire(input: unknown, path: string): RoutineRepertoire {
  const raw = object(
    input,
    ["schemaVersion", "choiceStream", "timingStream", "timingJitterMs", "routines"],
    path,
  );
  version(raw, path);
  return {
    schemaVersion: 1,
    choiceStream: text(raw.choiceStream, `${path}.choiceStream`),
    timingStream: text(raw.timingStream, `${path}.timingStream`),
    timingJitterMs: decimal(raw.timingJitterMs, `${path}.timingJitterMs`),
    routines: list(raw.routines, `${path}.routines`, (value, at) => {
      const entry = object(value, ["kind", "words", "where", "weight", "durationMs"], at);
      return {
        kind: text(entry.kind, `${at}.kind`),
        words: text(entry.words, `${at}.words`),
        where: entry.where as RoutineRepertoire["routines"][number]["where"],
        weight: integer(entry.weight, `${at}.weight`),
        durationMs: decimal(entry.durationMs, `${at}.durationMs`),
      };
    }),
  };
}

/** Decodes the JSON shape (`maxMargin` as a decimal string); `validateUtilityPolicy` checks bounds. */
function decisionPointsDeclaration(input: unknown, path: string): DecisionPointsDeclaration {
  const raw = object(input, ["schemaVersion", "points"], path);
  version(raw, path);
  return {
    schemaVersion: 1,
    points: list(raw.points, `${path}.points`, (value, at) => {
      const point = object(
        value,
        [
          "id",
          "trigger",
          "candidates",
          "signatureScope",
          "marginBuckets",
          "features",
          "modelAlias",
          "confidenceThreshold",
          "budget",
          "fallback",
        ],
        at,
        ["scope"],
      );
      const scope =
        point.scope === undefined
          ? undefined
          : object(point.scope, [], `${at}.scope`, ["actorIds", "archetypes"]);
      const trigger = object(point.trigger, ["kind"], `${at}.trigger`, ["maxMargin"]);
      const budget = object(point.budget, ["maxCalls", "maxMicrousd"], `${at}.budget`);
      const buckets = object(point.marginBuckets, ["noneMax", "smallMax"], `${at}.marginBuckets`);
      return {
        id: point.id,
        ...(scope === undefined
          ? {}
          : {
              scope: {
                ...(scope.actorIds === undefined
                  ? {}
                  : { actorIds: list(scope.actorIds, `${at}.scope.actorIds`, (id) => id) }),
                ...(scope.archetypes === undefined
                  ? {}
                  : { archetypes: list(scope.archetypes, `${at}.scope.archetypes`, (id) => id) }),
              },
            }),
        trigger:
          trigger.maxMargin === undefined
            ? { kind: trigger.kind }
            : {
                kind: trigger.kind,
                maxMargin: decimal(trigger.maxMargin, `${at}.trigger.maxMargin`),
              },
        candidates: point.candidates,
        signatureScope: point.signatureScope,
        marginBuckets: {
          noneMax: decimal(buckets.noneMax, `${at}.marginBuckets.noneMax`),
          smallMax: decimal(buckets.smallMax, `${at}.marginBuckets.smallMax`),
        },
        features: list(point.features, `${at}.features`, (feature) => feature),
        modelAlias: point.modelAlias,
        confidenceThreshold: integer(point.confidenceThreshold, `${at}.confidenceThreshold`),
        budget: {
          maxCalls: integer(budget.maxCalls, `${at}.budget.maxCalls`),
          maxMicrousd: integer(budget.maxMicrousd, `${at}.budget.maxMicrousd`),
        },
        fallback: point.fallback,
      } as DecisionPointDeclaration;
    }),
  };
}

/** Decodes the JSON shape; `validateUtilityPolicy` checks kinds, order and bounds. */
function ambiguityDeclaration(input: unknown, path: string): AmbiguityDeclaration {
  const raw = object(input, ["schemaVersion", "conditions"], path);
  if (raw.schemaVersion !== AMBIGUITY_DECLARATION_VERSION)
    fail(`${path}.schemaVersion`, "unsupported schema version");
  return {
    schemaVersion: AMBIGUITY_DECLARATION_VERSION,
    conditions: list(
      raw.conditions,
      `${path}.conditions`,
      (value, at) => ({ ...object(value, ["kind"], at, ["maxMarginBp"]) }) as AmbiguityCondition,
    ),
  };
}

function scriptedCognitionState(input: unknown, path: string): ScriptedCognitionState {
  const raw = object(input, ["schemaVersion", "source", "entries"], path);
  version(raw, path);
  if (raw.source !== "scripted") fail(`${path}.source`, 'expected the source "scripted"');
  return {
    schemaVersion: 1,
    source: "scripted",
    entries: list(raw.entries, `${path}.entries`, (value, at) => {
      const entry = object(
        value,
        ["ref", "kind", "actorId", "targetObjectId", "value", "effectiveAt"],
        at,
        ["attributedTo"],
      );
      if (entry.kind !== "belief" && entry.kind !== "memory")
        fail(`${at}.kind`, "expected belief or memory");
      return {
        ref: text(entry.ref, `${at}.ref`),
        kind: entry.kind,
        actorId: decodeOpaqueId(entry.actorId, "ObjectId", `${at}.actorId`),
        targetObjectId: decodeOpaqueId(entry.targetObjectId, "ObjectId", `${at}.targetObjectId`),
        value: integer(entry.value, `${at}.value`),
        effectiveAt: decimal(entry.effectiveAt, `${at}.effectiveAt`) as SimTimeMs,
        ...(entry.attributedTo === undefined
          ? {}
          : { attributedTo: decodeOpaqueId(entry.attributedTo, "ObjectId", `${at}.attributedTo`) }),
      };
    }),
  };
}
