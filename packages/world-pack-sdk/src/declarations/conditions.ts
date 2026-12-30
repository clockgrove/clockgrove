import type { VisitorDeclaration } from "../declaration.js";
import {
  fail,
  forEachEntry,
  isFaulty,
  type KnownIds,
  knownIds,
  type Report,
  readAll,
} from "../errors.js";
import { uses } from "../game/acts.js";
import { actionList, flag, list, unique } from "../validation/policy-fields.js";
import { exact, text } from "../validation/shape.js";
import type { VisitorEntity } from "../visitor-policy.js";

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
  readonly actions?: readonly (typeof actions)[number][];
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
): StateCondition[] {
  const targets = new Map(entities.map((entity) => [entity.id, entity]));
  const seen = new Set<string>();
  return readAll(report, list(value, path), (item, i) => {
    const at = `${path}[${i}]`;
    const row = exact(
      item,
      ["entityId", "state", "reason"],
      ["actions", "dark", "soundId"],
      at,
      "INVALID_POLICY",
    );
    const entityId = text(row.entityId, `${at}.entityId`, "INVALID_POLICY");
    const target = targets.get(entityId);
    if (!target) fail("INVALID_POLICY", `${at}.entityId`, "expected a listed entity");
    const state = states.find((name) => name === row.state);
    if (!state) fail("INVALID_POLICY", `${at}.state`, "unknown visitor state");
    if (state === "picked-up" && Object.hasOwn(row, "actions"))
      fail("INVALID_POLICY", `${at}.actions`, "picked-up applies to pickup alone");
    if (state === "found" && !target.discoverBy && !isFaulty(target))
      fail("INVALID_POLICY", `${at}.state`, "found requires discoverBy");
    unique(`${state}:${entityId}`, at, seen);
    const soundId = Object.hasOwn(row, "soundId")
      ? text(row.soundId, `${at}.soundId`, "INVALID_POLICY")
      : undefined;
    if (soundId && !soundIds.has(soundId))
      fail("INVALID_POLICY", `${at}.soundId`, "expected a listed standing sound");
    return {
      entityId,
      state,
      ...(Object.hasOwn(row, "actions")
        ? { actions: actionList(row.actions, `${at}.actions`, actions) }
        : {}),
      ...(Object.hasOwn(row, "dark") ? { dark: flag(row.dark, `${at}.dark`) } : {}),
      ...(soundId && { soundId }),
      reason: conditionReason(row.reason, `${at}.reason`),
    };
  });
}

export const conditionsDeclaration: VisitorDeclaration<"conditions"> = {
  id: "conditions",
  exit: {
    requires: {
      read(value, path) {
        const row = exact(value, ["entityId", "state", "reason"], [], path, "INVALID_POLICY");
        const state = row.state;
        if (state !== "held" && state !== "burning" && state !== "opened")
          return fail("INVALID_POLICY", `${path}.state`, "expected held, burning or opened");
        return {
          state,
          entityId: text(row.entityId, `${path}.entityId`, "INVALID_POLICY"),
          reason: conditionReason(row.reason, `${path}.reason`),
        };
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
        ),
    },
  },
};
