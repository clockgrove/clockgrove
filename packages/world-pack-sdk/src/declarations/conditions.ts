import type { VisitorDeclaration } from "../declaration.js";
import {
  fail,
  forEachEntry,
  isFaulty,
  type KnownIds,
  knownIds,
  type Report,
  readAll,
  readTogether,
} from "../errors.js";
import { uses } from "../game/acts.js";
import { actionList, flag, list, unique } from "../validation/policy-fields.js";
import { exact, text } from "../validation/shape.js";
import type { VisitorEntity, VisitorExit } from "../visitor-policy.js";

declare module "../declaration.js" {
  interface VisitorDeclarations {
    conditions: {
      policy: "stateConditions";
      exit: "requires";
    };
  }
}
declare module "../visitor-policy.js" {
  interface VisitorExit {
    readonly requires?: {
      readonly entityId: string;
      readonly state: "held" | "burning" | "opened";
      readonly reason: string;
    };
  }
  interface VisitorPolicy {
    readonly stateConditions?: readonly StateCondition[];
  }
}

const states = ["picked-up", "found", "marked", "broken", "opened", "consumed"] as const;
const actions = ["listen", "touch", "smell", "taste", "referee", ...uses] as const;

interface StateCondition {
  readonly entityId: string;
  readonly state: (typeof states)[number];
  readonly actions?: readonly string[];
  readonly dark?: boolean;
  readonly soundId?: string;
  readonly reason: string;
}

function conditionReason(value: unknown, path: string) {
  const reason = text(value, path, "INVALID_POLICY");
  if (reason.includes("\0") || /\p{Cs}/u.test(reason))
    fail("INVALID_POLICY", path, "jsonb holds no NUL or unpaired surrogate");
  return reason;
}

function stateConditions(
  value: unknown,
  path: string,
  entities: readonly VisitorEntity[],
  soundIds: KnownIds,
  report: Report,
  named: readonly string[],
): StateCondition[] {
  const targets = new Map(entities.map((entity) => [entity.id, entity]));
  const seen = new Set<string>();
  return readAll(report, list(value, path), (item, i) =>
    readTogether<StateCondition>((attempt, tell) => {
      const at = `${path}[${i}]`;
      const row = exact(
        item,
        ["entityId", "state", "reason"],
        ["actions", "dark", "soundId"],
        at,
        "INVALID_POLICY",
        tell,
      );
      const field = <T>(key: string, read: (value: unknown, at: string) => T) =>
        Object.hasOwn(row, key) ? attempt(() => read(row[key], `${at}.${key}`)) : undefined;
      const words = (value: unknown, where: string) => text(value, where, "INVALID_POLICY");
      const entityId = field("entityId", words);
      const target = entityId === undefined ? undefined : targets.get(entityId);
      if (entityId !== undefined && !target)
        tell("INVALID_POLICY", `${at}.entityId`, "expected a listed entity");
      const state = states.find((name) => name === row.state);
      if (!state) tell("INVALID_POLICY", `${at}.state`, "unknown visitor state");
      if (state === "picked-up" && Object.hasOwn(row, "actions"))
        tell("INVALID_POLICY", `${at}.actions`, "picked-up applies to pickup alone");
      if (state === "found" && target && !target.discoverBy && !isFaulty(target))
        tell("INVALID_POLICY", `${at}.state`, "found requires discoverBy");
      if (state && entityId !== undefined) attempt(() => unique(`${state}:${entityId}`, at, seen));
      const soundId = field("soundId", words);
      if (soundId && !soundIds.has(soundId))
        tell("INVALID_POLICY", `${at}.soundId`, "expected a listed standing sound");
      const acts = field("actions", (value, where) =>
        actionList(value, where, [...actions, ...named]),
      );
      const dark = field("dark", flag);
      return {
        entityId,
        state,
        ...(acts && { actions: acts }),
        ...(dark !== undefined && { dark }),
        ...(soundId && { soundId }),
        reason: field("reason", conditionReason),
      };
    }),
  );
}

export const conditionsDeclaration: VisitorDeclaration<"conditions"> = {
  id: "conditions",
  exit: {
    requires: {
      read(value, path) {
        return readTogether<NonNullable<VisitorExit["requires"]>>((attempt, report) => {
          const needed = ["entityId", "state", "reason"];
          const row = exact(value, needed, [], path, "INVALID_POLICY", report);
          const state = (["held", "burning", "opened"] as const).find((one) => one === row.state);
          if (!state) report("INVALID_POLICY", `${path}.state`, "expected held, burning or opened");
          return {
            state,
            entityId: attempt(() => text(row.entityId, `${path}.entityId`, "INVALID_POLICY")),
            reason: attempt(() => conditionReason(row.reason, `${path}.reason`)),
          };
        });
      },
    },
  },
  agrees: {
    order: 121,
    check({ policy, path, entityIds, report }) {
      forEachEntry(policy.spaces, (space, i) =>
        forEachEntry(space.exits, ({ requires }, j) => {
          if (requires && !entityIds.has(requires.entityId))
            report(
              "INVALID_POLICY",
              `${path}.spaces[${i}].exits[${j}].requires.entityId`,
              "expected a listed entity",
            );
        }),
      );
    },
  },
  policy: {
    stateConditions: {
      order: 120,
      read: (value, at, { policy, report }) =>
        stateConditions(
          value,
          at,
          policy.entities,
          knownIds(policy, "standingSounds", policy.standingSounds),
          report,
          policy.uses?.map((use) => use.name) ?? [],
        ),
    },
  },
};
