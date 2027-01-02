import type { ObjectId } from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import type { AuthoredAssetBinding } from "../changesets/entity.js";
import { findEntity } from "../entity-list.js";
import { BY_ATTRIBUTION, declare } from "../events/declaration.js";
import type { SectionReducer, WorldSection } from "../section.js";
import {
  compareNames,
  countRecords,
  requireEntity,
  requireName,
  uniqueNames,
} from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    bindings: {
      state: "assetBindings";
      events:
        | Readonly<{ type: "asset.bound"; payload: AuthoredAssetBinding }>
        | Readonly<{ type: "asset.rebound"; payload: AuthoredAssetBinding }>
        | Readonly<{ type: "asset.unbound"; payload: { bindingId: string } }>;
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly assetBindings?: readonly AuthoredAssetBinding[];
  }
}

const reduce: SectionReducer<"bindings"> = (state, event, advanced) => {
  switch (event.type) {
    case "asset.unbound": {
      const existing = state.assetBindings ?? [];
      const bindings = existing.filter((item) => item.bindingId !== event.payload.bindingId);
      if (bindings.length === existing.length)
        throw new DomainValidationError("event.payload.bindingId", "binding does not exist");
      return { ...advanced, assetBindings: bindings };
    }
    case "asset.bound":
    case "asset.rebound": {
      const bindings = state.assetBindings ?? [];
      const exists = bindings.some((binding) => binding.bindingId === event.payload.bindingId);
      if (
        findEntity(state.entities, event.payload.subjectId) === undefined ||
        (event.type === "asset.bound" ? exists : !exists)
      )
        throw new DomainValidationError(
          "event.payload",
          "asset binding requires its declared identity and an existing entity",
        );
      return {
        ...advanced,
        assetBindings: [
          ...bindings.filter((binding) => binding.bindingId !== event.payload.bindingId),
          event.payload,
        ].sort((a, b) => compareNames(a.bindingId, b.bindingId)),
      };
    }
  }
};

export const bindingsSection: WorldSection<"bindings"> = {
  id: "bindings",
  state: {
    assetBindings: {
      order: 210,
      check(state) {
        const bindings = state.assetBindings;
        if (!bindings) return;
        uniqueNames(
          bindings.map((binding) => binding.bindingId),
          "state.assetBindings",
        );
        const subjects = new Set<string>(state.entities.map((entity) => entity.objectId));
        for (const binding of bindings) {
          requireName(binding.assetId, "state.assetBindings.assetId");
          if (!subjects.has(binding.subjectId))
            throw new DomainValidationError("state.assetBindings.subjectId", "missing entity");
        }
        countRecords(bindings.length);
      },
      change(before, next) {
        if (next.assetBindings === before.assetBindings) return;
        const held = new Set(before.assetBindings);
        for (const binding of next.assetBindings ?? []) {
          if (held.has(binding)) continue;
          countRecords(1);
          requireName(binding.bindingId, "state.assetBindings");
          requireName(binding.assetId, "state.assetBindings.assetId");
          requireEntity(next, binding.subjectId as ObjectId);
          if (next.assetBindings!.some((b) => b !== binding && b.bindingId === binding.bindingId))
            throw new DomainValidationError("state.assetBindings", "names must be unique");
        }
      },
    },
  },
  events: {
    "asset.unbound": declare(1, BY_ATTRIBUTION, null, null),
    "asset.rebound": declare(1, BY_ATTRIBUTION, ["payload", "subjectId"], null),
    "asset.bound": declare(1, BY_ATTRIBUTION, ["payload", "subjectId"], null),
  },
  reduce,
};
