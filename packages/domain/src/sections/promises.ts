import type { SimTimeMs } from "@clockgrove/contracts";
import { DomainValidationError } from "../actor-process.js";
import { decimal, list, object } from "../decode.js";
import { declare } from "../events/declaration.js";
import {
  type PromiseEventData,
  samePromise,
  taskDone,
  validatePromisesAt,
  validateWorldPromise,
  validateWorldPromises,
  type WorldPromise,
} from "../promises.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { compareNames, countRecords, isOwnedFrozen, requireEntity } from "../state-checks.js";

declare module "../section.js" {
  interface WorldSections {
    promises: {
      state: "promises";
      events: PromiseEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly promises?: readonly WorldPromise[];
  }
}

const validatedPromises = new WeakSet<object>();

const reduce: SectionReducer<"promises"> = (state, event, advanced) => {
  switch (event.type) {
    case "social.promised": {
      validateWorldPromises([event.payload]);
      if (
        event.payload.createdAt !== event.simulationTime ||
        // A visitor's own act records what a character promised to do for them.
        (event.payload.task === undefined &&
          event.attribution.effectiveActorId !== event.payload.promisorId) ||
        state.promises?.some((p) => p.promiseId === event.payload.promiseId)
      )
        throw new DomainValidationError("event.payload", "invalid promise creation");
      requireEntity(state, event.payload.promisorId);
      if (event.payload.task === undefined) requireEntity(state, event.payload.recipientId);
      return {
        ...advanced,
        promises: [...(state.promises ?? []), event.payload].sort((a, b) =>
          compareNames(a.promiseId, b.promiseId),
        ),
      };
    }
    case "social.promise-kept":
    case "social.promise-broken":
    case "social.promise-expired": {
      const promise = state.promises?.find((p) => p.promiseId === event.payload.promiseId);
      if (
        promise === undefined ||
        !samePromise(promise, event.payload) ||
        (event.type === "social.promise-expired" ||
        (event.type === "social.promise-kept" && promise.task !== undefined)
          ? event.simulationTime !== promise.deadline
          : event.simulationTime >= promise.deadline ||
            event.attribution.effectiveActorId !== promise.promisorId)
      )
        throw new DomainValidationError(
          "event.payload",
          "promise outcome requires its pending commitment",
        );
      const { task } = promise;
      const gone =
        task && event.type === "social.promise-kept" ? taskDone(state, promise) : state.entities;
      if (gone === undefined)
        throw new DomainValidationError("event.payload.task", "the promised act is not possible");
      return {
        ...advanced,
        entities: gone,
        promises: state.promises!.filter((p) => p !== promise),
      };
    }
  }
};

export const promisesSection: WorldSection<"promises"> = {
  id: "promises",
  state: {
    promises: {
      order: 10,
      check(state) {
        if (!Array.isArray(state.promises)) validateWorldPromises(state.promises);
        const ids = new Set<string>();
        for (const [index, promise] of state.promises!.entries()) {
          if (!validatedPromises.has(promise)) {
            validateWorldPromise(promise, index);
            countRecords(1);
            if (isOwnedFrozen(promise)) validatedPromises.add(promise);
          }
          if (ids.has(promise.promiseId))
            throw new DomainValidationError(
              `state.promises[${index}].promiseId`,
              "invalid promise",
            );
          ids.add(promise.promiseId);
        }
        validatePromisesAt(state.promises!, state.simulationTime);
      },
      change(before, next) {
        if (next.promises === before.promises && next.simulationTime === before.simulationTime)
          return;
        const held = new Set(before.promises);
        const added = (next.promises ?? []).filter((promise) => !held.has(promise));
        for (const promise of added) {
          validateWorldPromise(promise, 0);
          countRecords(1);
          if (next.promises!.some((p) => p !== promise && p.promiseId === promise.promiseId))
            throw new DomainValidationError("state.promises", "invalid promise");
        }
        validatePromisesAt(next.promises ?? [], next.simulationTime);
      },
      decode(value, path) {
        const promises = list(value, path, (input, at) => {
          const entry = object(
            input,
            ["promiseId", "promisorId", "recipientId", "text", "createdAt", "deadline"],
            at,
            ["task"],
          );
          return {
            ...entry,
            createdAt: decimal(entry.createdAt, `${at}.createdAt`) as SimTimeMs,
            deadline: decimal(entry.deadline, `${at}.deadline`) as SimTimeMs,
          };
        });
        validateWorldPromises(promises);
        return promises;
      },
    },
  },
  events: {
    "social.promised": declare(1, ["payload", "promisorId"], ["payload", "recipientId"], null),
    "social.promise-kept": declare(1, ["payload", "promisorId"], ["payload", "recipientId"], null),
    "social.promise-broken": declare(
      1,
      ["payload", "promisorId"],
      ["payload", "recipientId"],
      null,
    ),
    "social.promise-expired": declare(1, null, ["payload", "promisorId"], null),
  },
  reduce,
};
