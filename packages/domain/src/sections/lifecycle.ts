import { decodeOpaqueId, type ObjectId, type SimTimeMs } from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import { releaseHeld } from "../belief-acts.js";
import { withoutExchangesOf } from "../characters.js";
import { decimal, fail, integer, list, object, text, version } from "../decode.js";
import { findEntity, withEntities } from "../entity-list.js";
import { declare } from "../events/declaration.js";
import {
  findLifecycleLife,
  LIFECYCLE_MAX_ENTRIES,
  LIFECYCLE_POLICY_VERSION,
  type LifecycleEntry,
  type LifecycleEventData,
  type LifecycleKind,
  type LifecyclePolicy,
  type LifecycleSeasonalHook,
  type LifecycleState,
  livesKept,
  moveDeadToLineage,
  validateLifecyclePolicy,
  validateLifecycleState,
} from "../lifecycle/lifecycle.js";
import { characterHolder, withoutLiftsOf } from "../people.js";
import type { SectionReducer, WorldSection } from "../section.js";
import {
  compareNames,
  livesPart,
  requireBasisPoints,
  requireEntity,
  requireName,
} from "../state-checks.js";
import type { WorldState } from "../world.js";

declare module "../section.js" {
  interface WorldSections {
    lifecycle: {
      policy: "lifecycle";
      state: "lifecycle";
      events: LifecycleEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    /** Optional, versioned and allowed only with `wellbeing`; absent keeps the canonical encoding. */
    readonly lifecycle?: LifecyclePolicy;
  }
  interface WorldState {
    /** Present exactly when the policy declares a lifecycle. */
    readonly lifecycle?: LifecycleState;
  }
}

const reduce: SectionReducer<"lifecycle"> = (state, event, advanced, elsewhere) => {
  switch (event.type) {
    case "lifecycle.conceived": {
      const { lifecycle, entry } = requireLifecycleEntry(state, event.payload.objectId);
      requireName(event.payload.childId, "event.childId");
      if (entry.death !== null || entry.gestation !== null)
        throw new DomainValidationError(
          "event.objectId",
          "only a living, non-gestating actor conceives",
        );
      if (event.payload.coParentId !== null) {
        const coParent = requireLifecycleEntry(state, event.payload.coParentId).entry;
        if (coParent.death !== null || event.payload.coParentId === entry.objectId)
          throw new DomainValidationError("event.coParentId", "must be another living actor");
      }
      if (
        findEntity(state.entities, event.payload.childId) !== undefined ||
        elsewhere.holds(event.payload.childId)
      )
        throw new DomainValidationError("event.childId", "the child id already names an entity");
      if (typeof event.payload.dueAt !== "bigint" || event.payload.dueAt <= event.simulationTime)
        throw new DomainValidationError("event.dueAt", "must lie after the conception");
      return {
        ...advanced,
        lifecycle: {
          ...lifecycle,
          entries: lifecycle.entries.map((candidate) =>
            candidate === entry
              ? {
                  ...candidate,
                  conceptions: candidate.conceptions + 1,
                  gestation: {
                    conceivedAt: event.simulationTime,
                    dueAt: event.payload.dueAt,
                    coParentId: event.payload.coParentId,
                    childId: event.payload.childId,
                    milestoneIndex: 0,
                  },
                }
              : candidate,
          ),
        },
      };
    }
    case "lifecycle.gestation-milestone": {
      const { lifecycle, entry } = requireLifecycleEntry(state, event.payload.objectId);
      const gestation = entry.gestation;
      if (
        entry.death !== null ||
        gestation === null ||
        gestation.childId !== event.payload.childId ||
        gestation.milestoneIndex !== event.payload.milestoneIndex ||
        event.payload.milestoneIndex >= 8
      )
        throw new DomainValidationError(
          "event.milestoneIndex",
          "must be the next milestone of the gestation",
        );
      requireName(event.payload.milestoneName, "event.milestoneName");
      return {
        ...advanced,
        lifecycle: {
          ...lifecycle,
          entries: lifecycle.entries.map((candidate) =>
            candidate === entry
              ? {
                  ...candidate,
                  gestation: { ...gestation, milestoneIndex: gestation.milestoneIndex + 1 },
                }
              : candidate,
          ),
        },
      };
    }
    case "lifecycle.born": {
      // Preserve #358's cleanup cadence on replay. This is a trigger for moving unpinned
      // dead, independent of the number of living residents admitted (#1965).
      const compactAt = 128;
      const room =
        state.lifecycle !== undefined &&
        (state.lifecycle.entries.length >= compactAt ||
          state.entities.length + elsewhere.things >= compactAt)
          ? moveDeadToLineage(state, elsewhere)
          : state;
      const { lifecycle, entry } = requireLifecycleEntry(room, event.payload.gestatingParentId);
      const parent = requireEntity(room, event.payload.gestatingParentId);
      const gestation = entry.gestation;
      const childId = event.payload.childId;
      requireName(childId, "event.childId");
      if (
        entry.death !== null ||
        gestation === null ||
        gestation.childId !== childId ||
        gestation.dueAt !== event.simulationTime ||
        gestation.coParentId !== event.payload.coParentId
      )
        throw new DomainValidationError("event.childId", "does not match the gestation due now");
      if (findEntity(room.entities, childId) !== undefined || elsewhere.holds(childId))
        throw new DomainValidationError("event.childId", "the child id already names an entity");
      if (room.place === undefined && lifecycle.entries.length >= livesKept(room))
        throw new DomainValidationError("event.childId", "the lifecycle record is full");
      if (room.wellbeing === undefined)
        throw new DomainValidationError("state.wellbeing", "the state has no wellbeing record");
      const coParent =
        event.payload.coParentId === null
          ? undefined
          : findLifecycleLife(lifecycle, event.payload.coParentId);
      if (event.payload.coParentId !== null && coParent === undefined)
        throw new DomainValidationError("event.coParentId", "entity has no lifecycle entry");
      const parentIds = [
        entry.objectId,
        ...(coParent === undefined ? [] : [coParent.objectId]),
      ].sort(compareNames);
      const child: LifecycleEntry = {
        objectId: childId,
        householdId: entry.householdId,
        parentIds,
        generation: Math.max(entry.generation, coParent?.generation ?? 0) + 1,
        bornAt: event.simulationTime,
        stageIndex: 0,
        conceptions: 0,
        lastBirthAt: null,
        gestation: null,
        death: null,
      };
      const entry2 = { ...entry, lastBirthAt: event.simulationTime, gestation: null };
      return {
        ...room,
        revision: advanced.revision,
        simulationTime: advanced.simulationTime,
        entities: withEntities(room.entities, [
          [
            childId,
            {
              objectId: childId,
              spaceId: parent.spaceId,
              archetypeId: parent.archetypeId,
              pose: parent.pose,
              lifecycle: { status: "active" as const },
              // A child speaks in its parent's voice, as it takes the parent's archetype.
              ...(parent.conversationMode === undefined
                ? {}
                : {
                    conversationMode: parent.conversationMode,
                    ...(parent.scriptedConversationLines === undefined
                      ? {}
                      : { scriptedConversationLines: parent.scriptedConversationLines }),
                  }),
              needs: {
                hunger: 0,
                wetness: 0,
                integratedAt: event.simulationTime,
                hungerRemainder: 0n,
                wetnessRemainder: 0n,
              },
            },
          ],
        ]),
        wellbeing: {
          entries: [
            ...room.wellbeing.entries,
            {
              objectId: childId,
              thirst: 0,
              thirstRemainder: 0n,
              health: 10_000,
              healthRemainder: 0n,
              comfort: "comfortable" as const,
              integratedAt: event.simulationTime,
            },
          ].sort((left, right) => compareNames(left.objectId, right.objectId)),
        },
        lifecycle: {
          ...lifecycle,
          entries: [
            ...lifecycle.entries.map((candidate) => (candidate === entry ? entry2 : candidate)),
            child,
          ].sort((left, right) => compareNames(left.objectId, right.objectId)),
        },
      };
    }
    case "lifecycle.stage-changed": {
      const { lifecycle, entry } = requireLifecycleEntry(state, event.payload.objectId);
      if (
        entry.death !== null ||
        event.payload.stageIndex !== entry.stageIndex + 1 ||
        event.payload.stageIndex > 15
      )
        throw new DomainValidationError("event.stageIndex", "must advance the stage by one");
      requireName(event.payload.stageName, "event.stageName");
      return {
        ...advanced,
        lifecycle: {
          ...lifecycle,
          entries: lifecycle.entries.map((candidate) =>
            candidate === entry
              ? { ...candidate, stageIndex: event.payload.stageIndex }
              : candidate,
          ),
        },
      };
    }
    case "lifecycle.died": {
      return lifecycleDeath(advanced, event.payload);
    }
    case "lifecycle.successor-intended": {
      const { entry } = requireLifecycleEntry(state, event.payload.objectId);
      if (entry.death === null)
        throw new DomainValidationError(
          "event.objectId",
          "only a deceased actor has a successor intent",
        );
      requireName(event.payload.successorId, "event.successorId");
      requireName(event.payload.rule, "event.rule");
      return advanced;
    }
  }
};

export const lifecycleSection: WorldSection<"lifecycle"> = {
  id: "lifecycle",
  policy: {
    lifecycle: {
      order: 160,
      check: (policy, _, unread) =>
        validateLifecyclePolicy(
          policy.lifecycle,
          policy.wellbeing,
          undefined,
          !unread.has("wellbeing"),
        ),
      decode: lifecyclePolicy,
    },
  },
  state: {
    lifecycle: {
      order: 180,
      ...livesPart("lifecycle", validateLifecycleState),
      decode: lifecycleState,
    },
  },
  events: {
    "lifecycle.conceived": {
      ...declare(1, ["payload", "objectId"], ["payload", "childId"], null),
      feed: "lifecycle",
    },
    "lifecycle.gestation-milestone": declare(1, null, ["payload", "objectId"], null),
    "lifecycle.born": {
      ...declare(1, ["payload", "gestatingParentId"], ["payload", "childId"], null),
      feed: "lifecycle",
    },
    "lifecycle.stage-changed": {
      ...declare(1, null, ["payload", "objectId"], null),
      feed: "lifecycle",
    },
    "lifecycle.died": { ...declare(1, null, ["payload", "objectId"], null), feed: "lifecycle" },
    "lifecycle.successor-intended": declare(
      1,
      ["payload", "objectId"],
      ["payload", "successorId"],
      null,
    ),
  },
  reduce,
};

function requireLifecycleEntry(
  state: WorldState,
  objectId: ObjectId,
): { lifecycle: LifecycleState; entry: LifecycleEntry } {
  if (state.lifecycle === undefined)
    throw new DomainValidationError("state.lifecycle", "the state has no lifecycle record");
  const entry = state.lifecycle.entries.find((candidate) => candidate.objectId === objectId);
  if (entry === undefined)
    throw new DomainValidationError("event.objectId", "entity has no lifecycle entry");
  return { lifecycle: state.lifecycle, entry };
}

const LIFECYCLE_KIND_KEYS = [
  "stages",
  "lifespanMs",
  "deathHealth",
  "reproduction",
  "successorRule",
];

function lifecyclePolicy(input: unknown, path: string): LifecyclePolicy {
  // The version first: a retired single-kind record is refused for its version, not its fields.
  const raw = object(input, ["schemaVersion"], path, ["kinds", ...LIFECYCLE_KIND_KEYS, "seasonal"]);
  if (raw.schemaVersion !== LIFECYCLE_POLICY_VERSION)
    fail(`${path}.schemaVersion`, "unsupported schema version");
  object(input, ["schemaVersion", "kinds"], path);
  return {
    schemaVersion: LIFECYCLE_POLICY_VERSION,
    kinds: list(raw.kinds, `${path}.kinds`, (value, at) => {
      const kind = object(value, [...LIFECYCLE_KIND_KEYS, "archetypes"], at, ["seasonal"]);
      return {
        archetypes: list(kind.archetypes, `${at}.archetypes`, text),
        ...lifecycleKind(kind, at),
      };
    }),
  };
}

function lifecycleKind(raw: Record<string, unknown>, path: string): LifecycleKind {
  const reproduction = object(
    raw.reproduction,
    [
      "fertileStages",
      "conceptionIntervalMs",
      "conceptionChance",
      "coParent",
      "gestationMs",
      "gestationMilestones",
      "cooldownMs",
      "maxPopulation",
    ],
    `${path}.reproduction`,
  );
  if (reproduction.coParent !== "required" && reproduction.coParent !== "none")
    fail(`${path}.reproduction.coParent`, "expected required or none");
  const seasonalRaw = raw.seasonal;
  let seasonal: LifecycleSeasonalHook | undefined;
  if (seasonalRaw !== undefined) {
    const hook = object(
      seasonalRaw,
      ["schemaVersion", "yearLengthMs", "seasons", "conceptionSeasons"],
      `${path}.seasonal`,
    );
    version(hook, `${path}.seasonal`);
    seasonal = {
      schemaVersion: 1,
      yearLengthMs: decimal(hook.yearLengthMs, `${path}.seasonal.yearLengthMs`),
      seasons: list(hook.seasons, `${path}.seasonal.seasons`, (value, at) => {
        const season = object(value, ["name", "startMs"], at);
        return {
          name: text(season.name, `${at}.name`),
          startMs: decimal(season.startMs, `${at}.startMs`),
        };
      }),
      conceptionSeasons: list(hook.conceptionSeasons, `${path}.seasonal.conceptionSeasons`, text),
    };
  }
  if (raw.successorRule !== null) text(raw.successorRule, `${path}.successorRule`);
  return {
    stages: list(raw.stages, `${path}.stages`, (value, at) => {
      const stage = object(value, ["name", "startsAtAgeMs"], at);
      return {
        name: text(stage.name, `${at}.name`),
        startsAtAgeMs: decimal(stage.startsAtAgeMs, `${at}.startsAtAgeMs`),
      };
    }),
    lifespanMs: decimal(raw.lifespanMs, `${path}.lifespanMs`),
    deathHealth: integer(raw.deathHealth, `${path}.deathHealth`),
    reproduction: {
      fertileStages: list(reproduction.fertileStages, `${path}.reproduction.fertileStages`, text),
      conceptionIntervalMs: decimal(
        reproduction.conceptionIntervalMs,
        `${path}.reproduction.conceptionIntervalMs`,
      ),
      conceptionChance: integer(
        reproduction.conceptionChance,
        `${path}.reproduction.conceptionChance`,
      ),
      coParent: reproduction.coParent,
      gestationMs: decimal(reproduction.gestationMs, `${path}.reproduction.gestationMs`),
      gestationMilestones: list(
        reproduction.gestationMilestones,
        `${path}.reproduction.gestationMilestones`,
        (value, at) => {
          const milestone = object(value, ["name", "atMs"], at);
          return {
            name: text(milestone.name, `${at}.name`),
            atMs: decimal(milestone.atMs, `${at}.atMs`),
          };
        },
      ),
      cooldownMs: decimal(reproduction.cooldownMs, `${path}.reproduction.cooldownMs`),
      maxPopulation: integer(reproduction.maxPopulation, `${path}.reproduction.maxPopulation`),
    },
    successorRule: raw.successorRule as string | null,
    ...(seasonal === undefined ? {} : { seasonal }),
  };
}

function lifecycleState(input: unknown, path: string): LifecycleState {
  const raw = object(input, ["households", "entries"], path);
  const byText = (left: string, right: string): number =>
    left === right ? 0 : left < right ? -1 : 1;
  const decoded = {
    households: list(raw.households, `${path}.households`, text, LIFECYCLE_MAX_ENTRIES),
    entries: list(
      raw.entries,
      `${path}.entries`,
      (value, at) => {
        const entry = object(
          value,
          [
            "objectId",
            "householdId",
            "parentIds",
            "generation",
            "bornAt",
            "stageIndex",
            "conceptions",
            "lastBirthAt",
            "gestation",
            "death",
          ],
          at,
        );
        const gestation =
          entry.gestation === null
            ? null
            : (() => {
                const record = object(
                  entry.gestation,
                  ["conceivedAt", "dueAt", "coParentId", "childId", "milestoneIndex"],
                  `${at}.gestation`,
                );
                return {
                  conceivedAt: decimal(
                    record.conceivedAt,
                    `${at}.gestation.conceivedAt`,
                  ) as SimTimeMs,
                  dueAt: decimal(record.dueAt, `${at}.gestation.dueAt`) as SimTimeMs,
                  coParentId:
                    record.coParentId === null
                      ? null
                      : decodeOpaqueId(record.coParentId, "ObjectId", `${at}.gestation.coParentId`),
                  childId: decodeOpaqueId(record.childId, "ObjectId", `${at}.gestation.childId`),
                  milestoneIndex: integer(record.milestoneIndex, `${at}.gestation.milestoneIndex`),
                };
              })();
        const death =
          entry.death === null
            ? null
            : (() => {
                const record = object(entry.death, ["diedAt", "cause"], `${at}.death`, [
                  "authoredSuccessorRule",
                ]);
                if (record.cause !== "lifespan" && record.cause !== "health")
                  fail(`${at}.death.cause`, "expected lifespan or health");
                return {
                  diedAt: decimal(record.diedAt, `${at}.death.diedAt`) as SimTimeMs,
                  cause: record.cause as "lifespan" | "health",
                  ...(record.authoredSuccessorRule !== undefined
                    ? {
                        authoredSuccessorRule:
                          record.authoredSuccessorRule === null
                            ? null
                            : text(
                                record.authoredSuccessorRule,
                                `${at}.death.authoredSuccessorRule`,
                              ),
                      }
                    : {}),
                };
              })();
        return {
          objectId: decodeOpaqueId(entry.objectId, "ObjectId", `${at}.objectId`),
          householdId: text(entry.householdId, `${at}.householdId`),
          parentIds: list(entry.parentIds, `${at}.parentIds`, (id, idAt) =>
            decodeOpaqueId(id, "ObjectId", idAt),
          ),
          generation: integer(entry.generation, `${at}.generation`),
          bornAt: decimal(entry.bornAt, `${at}.bornAt`),
          stageIndex: integer(entry.stageIndex, `${at}.stageIndex`),
          conceptions: integer(entry.conceptions, `${at}.conceptions`),
          lastBirthAt:
            entry.lastBirthAt === null
              ? null
              : (decimal(entry.lastBirthAt, `${at}.lastBirthAt`) as SimTimeMs),
          gestation,
          death,
        };
      },
      LIFECYCLE_MAX_ENTRIES,
    ),
  };
  // Input order is not meaningful: the record is canonicalized by id (duplicates stay and are refused).
  return {
    households: [...decoded.households].sort(byText),
    entries: [...decoded.entries].sort((left, right) => byText(left.objectId, right.objectId)),
  } as LifecycleState;
}

/** What a death makes of `state`, whose revision and time its event has moved on. */
export function lifecycleDeath(
  state: WorldState,
  payload: Extract<LifecycleEventData, { type: "lifecycle.died" }>["payload"],
): WorldState {
  const { lifecycle, entry } = requireLifecycleEntry(state, payload.objectId);
  const entity = requireEntity(state, payload.objectId);
  if (entry.death !== null || entity.lifecycle?.status === "dead" || entity.needs === undefined)
    throw new DomainValidationError("event.objectId", "only a living needs actor dies");
  if (payload.cause !== "lifespan" && payload.cause !== "health")
    throw new DomainValidationError("event.cause", "unsupported cause of death");
  requireBasisPoints(payload.health, "event.health");
  const { lost } = payload;
  if (lost && (entity.resource?.kind !== lost.kind || entity.resource.quantity !== lost.quantity))
    throw new DomainValidationError("event.lost", "a group dies whole");
  return {
    ...withoutLiftsOf(withoutExchangesOf(state, payload.objectId), {
      person: characterHolder(payload.objectId),
    }),
    entities: withEntities(releaseHeld(state.entities, entity), [
      [
        entity.objectId,
        {
          ...entity,
          ...(lost && { resource: { kind: lost.kind, quantity: 0 } }),
          lifecycle: { status: "dead" as const },
        },
      ],
    ]),
    lifecycle: {
      ...lifecycle,
      entries: lifecycle.entries.map((candidate) =>
        candidate === entry
          ? {
              ...candidate,
              gestation: null,
              death: {
                diedAt: state.simulationTime,
                cause: payload.cause,
                ...(state.successorPolicy !== undefined
                  ? { authoredSuccessorRule: state.successorPolicy?.rule ?? null }
                  : {}),
              },
            }
          : candidate,
      ),
    },
  };
}
