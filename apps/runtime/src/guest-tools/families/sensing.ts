import { turnAct } from "@clockgrove/contracts/client";
import type { GuestFamily, GuestLook } from "../family.js";
import { placeActions } from "../place-actions.js";
import { type Fields, list, message } from "../schema.js";

declare module "../family.js" {
  interface GuestFamilies {
    sensing: true;
  }
  interface GuestLook {
    readonly you?: unknown;
    readonly leader?: unknown;
    readonly mode?: unknown;
    readonly visibleFacts?: unknown;
    readonly lightWords?: unknown;
    readonly light?: unknown;
    readonly lightLeft?: unknown;
    readonly burning?: unknown;
    readonly place: {
      readonly id: unknown;
      readonly name: unknown;
      readonly article?: unknown;
      readonly proper?: unknown;
      readonly description: unknown;
    };
    readonly withoutHearing?: true;
    readonly heard?: readonly unknown[];
    readonly things: readonly {
      readonly id: unknown;
      readonly name: unknown;
      readonly article?: unknown;
      readonly proper?: unknown;
      readonly description: unknown;
    }[];
    readonly people: readonly {
      readonly id: unknown;
      readonly name: unknown;
      readonly article?: unknown;
      readonly proper?: unknown;
      readonly kind: unknown;
      readonly carrying?: readonly unknown[];
    }[];
    /** The place's speed in percent, and what anyone there is told, while its time isn't the world's. */
    readonly pace?: unknown;
    /** They were invited only to watch. */
    readonly watching?: true;
  }
}

// A look can include old changes. Only a perception citing one can bring it into the turn.
const changesByLook = new WeakMap<GuestLook, unknown>();
export const sensingGuestFamily: GuestFamily<"sensing"> = {
  id: "sensing",
  commands: {
    "visitor.sense": {
      performed({ payload }, receipt) {
        const action = message(payload?.action);
        return action && turnAct(action.kind, action, receipt);
      },
    },
  },
  answered({ value }) {
    const found = list(value.found).map(({ id, name, proper, article }) => ({
      id,
      name,
      proper,
      article,
    }));
    return {
      ...(found.length && { found }),
      ...(value.lightChanged === true && { lightChanged: true }),
    };
  },
  look: {
    remember(look, seen) {
      if (seen.soundChanges) changesByLook.set(look, seen.soundChanges);
    },
    perceptions(look, items) {
      const changes = new Map<unknown, Fields>();
      for (const { eventId, kind, sound, exit, distanceM } of list(changesByLook.get(look)))
        changes.set(eventId, { kind, sound, exit, distanceM });
      if (!changes.size) return items;
      return items.map((item) => {
        const change =
          Array.isArray(item.eventIds) && item.eventIds.map((id) => changes.get(id)).find(Boolean);
        return change ? { ...item, change } : item;
      });
    },
    fields: {
      visibleFacts: { order: 12, value: (seen) => seen.visibleFacts },
      lightWords: { order: 12, value: (seen) => seen.lightWords },
      lightLeft: { order: 13, value: (seen) => seen.lightLeft },
      burning: { order: 12, value: (seen) => seen.burning },
      light: { order: 11, value: (seen) => seen.light },
      place: {
        order: 10,
        value: ({ spaceId, name, description, proper, article }) => ({
          id: spaceId,
          name,
          description,
          proper,
          article,
        }),
      },
      withoutHearing: {
        order: 16,
        value: (seen) => (seen.withoutHearing === true ? true : undefined),
      },
      heard: {
        order: 15,
        value: ({ heard }) => (Array.isArray(heard) && heard.length ? heard : undefined),
      },
      pace: { order: 20, value: (seen) => seen.pace },
      things: {
        order: 30,
        value: (seen) =>
          list(seen.entities).map(({ id, name, proper, article, description, container, lit }) => ({
            id,
            name,
            proper,
            article,
            description,
            container,
            lit,
          })),
      },
      you: { order: 59, value: (seen) => seen.you },
      people: {
        order: 60,
        value: (seen) =>
          list(seen.people).map(({ id, name, proper, article, kind, carrying }) => ({
            id,
            name,
            proper,
            article,
            kind,
            ...(Array.isArray(carrying) && { carrying }),
          })),
      },
      leader: { order: 61, value: (seen) => seen.leader },
      mode: { order: 62, value: (seen) => seen.mode },
      watching: { order: 65, value: (seen) => (seen.watching === true ? true : undefined) },
    },
    actions: [
      {
        order: 68,
        actions: (seen) => [...list(seen.playerActs), ...list(seen.writingActs), { kind: "sound" }],
      },
      {
        order: 70,
        watching: true,
        actions: (seen) => [{ kind: "wait" }, ...placeActions(seen.spaceId)],
      },
    ],
  },
};
