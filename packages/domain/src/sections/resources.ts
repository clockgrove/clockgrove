import { ContractDecodeError, PERCEPTION_MODALITIES } from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import { list, object, text } from "../decode.js";
import { note, together } from "../faults.js";
import type { WorldSection } from "../section.js";
import { requireName, uniqueNames } from "../state-checks.js";
import type { WorldBehaviorPolicy } from "../world.js";

declare module "../section.js" {
  interface WorldSections {
    resources: {
      policy: "resourcePerception" | "resourceAccess";
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    /** Derived from the pack's perception declaration, never authored on the behavior policy. */
    readonly resourcePerception?: {
      readonly actors: readonly string[];
      readonly modalities: readonly string[];
      readonly policy: Readonly<Record<string, unknown>>;
    };
    readonly resourceAccess?: readonly Readonly<{
      objectId: string;
      mode: "share" | "compete";
    }>[];
  }
}

export const resourcesSection: WorldSection<"resources"> = {
  id: "resources",
  policy: {
    resourcePerception: {
      order: 10,
      check: (policy) => validateResourcePerception(policy.resourcePerception),
    },
    resourceAccess: {
      order: 20,
      check(policy) {
        const entries = policy.resourceAccess;
        if (!Array.isArray(entries) || entries.length > 64)
          throw new DomainValidationError("policy.resourceAccess", "expected at most 64 holders");
        const seen = new Set<string>();
        together<void>((attempt) => {
          entries.forEach((entry, index) => {
            const path = `policy.resourceAccess[${index}]`;
            const bad = (at: string, message: string) =>
              note(attempt, new DomainValidationError(`${path}${at}`, message));
            if (entry === null || typeof entry !== "object")
              return bad("", "expected objectId and mode");
            const { objectId, mode, ...others } = entry;
            // The holder is named as it always was, then each of its fields at fault.
            const fields = Object.keys(entry).length;
            if (fields !== 2 || !Object.hasOwn(entry, "objectId") || !Object.hasOwn(entry, "mode"))
              bad("", "expected objectId and mode");
            attempt(() => requireName(objectId, `${path}.objectId`));
            if (typeof objectId === "string" && (objectId.length > 512 || seen.has(objectId)))
              bad(".objectId", "holder must be unique and at most 512 characters");
            if (mode !== "share" && mode !== "compete") bad(".mode", "expected share or compete");
            for (const key of Object.keys(others)) bad(`.${key}`, "expected objectId and mode");
            seen.add(objectId);
          });
        });
      },
      decode: (input, path) =>
        list(input, path, (value, at) => {
          const raw = object(value, ["objectId", "mode"], at);
          if (raw.mode !== "share" && raw.mode !== "compete")
            throw new ContractDecodeError(`${at}.mode`, "expected share or compete");
          return { objectId: text(raw.objectId, `${at}.objectId`), mode: raw.mode };
        }),
    },
  },
};

export function validateResourcePerception(
  value: unknown,
): asserts value is NonNullable<WorldBehaviorPolicy["resourcePerception"]> {
  const path = "policy.resourcePerception";
  const record = value as Record<string, unknown>;
  if (
    typeof value !== "object" ||
    value === null ||
    Object.keys(value).length !== 3 ||
    !Array.isArray(record.actors) ||
    !record.actors.length ||
    !Array.isArray(record.modalities) ||
    !record.modalities.length ||
    !record.modalities.every((item) => PERCEPTION_MODALITIES.includes(item)) ||
    typeof record.policy !== "object" ||
    record.policy === null ||
    Array.isArray(record.policy) ||
    !("version" in record.policy) ||
    record.policy.version !== 3
  )
    throw new DomainValidationError(
      path,
      "expected actors, modalities and a version 3 audience policy",
    );
  together<void>((attempt) => {
    attempt(() => uniqueNames(record.actors as string[], `${path}.actors`));
    attempt(() => uniqueNames(record.modalities as string[], `${path}.modalities`));
  });
}
