import { decodeOpaqueId, type SimTimeMs } from "@clockgrove/contracts";
import { decimal, fail, integer, list, object, text, version } from "../decode.js";
import { EnvironmentValidationError } from "../environment/environment.js";
import { BY_ATTRIBUTION, declare } from "../events/declaration.js";
import { note, together } from "../faults.js";
import type { SectionReducer, WorldSection } from "../section.js";
import { listPart, requireEntity, validateOwnedPart } from "../state-checks.js";
import {
  reduceSurfaceEvent,
  type SurfaceCarried,
  type SurfaceChannel,
  type SurfaceEffect,
  type SurfaceEventData,
  type SurfaceMark,
  type SurfaceModality,
  type SurfacePolicy,
  type SurfaceState,
  type SurfaceZone,
  validateSurfacePolicy,
  validateSurfaceState,
} from "../surface.js";

declare module "../section.js" {
  interface WorldSections {
    surfaces: {
      policy: "surfaces";
      state: "surfaces";
      events: SurfaceEventData;
    };
  }
}
declare module "../world.js" {
  interface WorldBehaviorPolicy {
    /** Optional graded surface memory (scratches, worn paths); absent keeps the canonical encoding. */
    readonly surfaces?: SurfacePolicy;
  }
  interface WorldState {
    /** Present exactly when the policy declares `surfaces`. */
    readonly surfaces?: SurfaceState;
  }
}

const reduce: SectionReducer<"surfaces"> = (state, event, advanced) => {
  switch (event.type) {
    case "surface.interacted":
      requireEntity(state, event.payload.actorId);
      return { ...advanced, surfaces: reduceSurfaceEvent(state, event) };
    case "surface.band-crossed":
    case "surface.carried-drained":
    case "surface.repaired":
      return { ...advanced, surfaces: reduceSurfaceEvent(state, event) };
  }
};

export const surfacesSection: WorldSection<"surfaces"> = {
  id: "surfaces",
  policy: {
    surfaces: {
      order: 70,
      check: (policy) => validateSurfacePolicy(policy.surfaces),
      decode: surfacePolicy,
    },
  },
  agrees: {
    order: 90,
    check(policy, _, unread) {
      if (!Object.hasOwn(policy, "surfaces")) return;
      const { environment, surfaces } = policy;
      const lightBands = unread.has("environment")
        ? undefined
        : new Set(environment?.phases?.map((phase) => phase.lightBand));
      together<void>((attempt) => {
        const bad = (path: string, message: string) =>
          note(attempt, new EnvironmentValidationError(path, message));
        surfaces!.channels.forEach((channel, i) => {
          const at = `policy.surfaces.channels[${i}].recovery`;
          const recovery = channel?.recovery;
          if (recovery?.driver !== "rain" && recovery?.driver !== "growth") return;
          if (environment === undefined)
            bad(`${at}.driver`, "surface driver requires an environment");
          else if (recovery.driver === "growth" && Array.isArray(recovery.lightBands))
            recovery.lightBands.forEach((band, k) => {
              if (lightBands?.has(band) === false)
                bad(
                  `${at}.lightBands[${k}]`,
                  "growth light band is not a phase light band of the environment",
                );
            });
        });
      });
    },
  },
  state: {
    surfaces: {
      order: 130,
      check: (state) => validateOwnedPart(state.surfaces, validateSurfaceState),
      change: listPart(
        "surfaces",
        validateSurfaceState,
        (r: SurfaceState["zones"][number] | SurfaceState["carried"][number]) =>
          "zoneId" in r ? r.zoneId : `${r.objectId}\u0000${r.channel}`,
        Number.POSITIVE_INFINITY,
      ),
      decode: surfaceState,
    },
  },
  events: {
    "surface.interacted": declare(1, ["payload", "actorId"], null, null),
    "surface.band-crossed": declare(1, null, null, null),
    "surface.carried-drained": declare(1, null, ["payload", "actorId"], null),
    "surface.repaired": declare(1, BY_ATTRIBUTION, null, null),
  },
  reduce,
};

function surfacePolicy(input: unknown, path: string): SurfacePolicy {
  const raw = object(
    input,
    ["schemaVersion", "budgets", "channels", "zones", "interactions"],
    path,
    ["senses"],
  );
  version(raw, path);
  const budgets = object(raw.budgets, ["zones", "marksPerZone"], `${path}.budgets`);
  const policy: SurfacePolicy = {
    schemaVersion: 1,
    budgets: {
      zones: integer(budgets.zones, `${path}.budgets.zones`),
      marksPerZone: integer(budgets.marksPerZone, `${path}.budgets.marksPerZone`),
    },
    channels: list(raw.channels, `${path}.channels`, (value, at): SurfaceChannel => {
      const channel = object(value, ["id", "max", "carried", "bands", "recovery"], at);
      const recovery = object(channel.recovery, ["driver"], `${at}.recovery`, [
        "amount",
        "periodMs",
        "lightBands",
      ]);
      if (typeof channel.carried !== "boolean") fail(`${at}.carried`, "expected a boolean");
      return {
        id: text(channel.id, `${at}.id`),
        max: integer(channel.max, `${at}.max`),
        carried: channel.carried,
        bands: list(channel.bands, `${at}.bands`, (band, bandAt) => {
          const raw = object(band, ["name", "min", "max"], bandAt, ["senses"]);
          return {
            name: text(raw.name, `${bandAt}.name`),
            min: integer(raw.min, `${bandAt}.min`),
            max: integer(raw.max, `${bandAt}.max`),
            ...(raw.senses === undefined
              ? {}
              : { senses: list(raw.senses, `${bandAt}.senses`, text) as SurfaceModality[] }),
          };
        }),
        recovery:
          recovery.driver === "time" || recovery.driver === "rain"
            ? {
                driver: recovery.driver,
                amount: integer(recovery.amount, `${at}.recovery.amount`),
                periodMs: decimal(recovery.periodMs, `${at}.recovery.periodMs`),
              }
            : recovery.driver === "growth"
              ? {
                  driver: "growth",
                  amount: integer(recovery.amount, `${at}.recovery.amount`),
                  periodMs: decimal(recovery.periodMs, `${at}.recovery.periodMs`),
                  lightBands: list(recovery.lightBands, `${at}.recovery.lightBands`, text),
                }
              : { driver: "none" },
      };
    }),
    zones: list(raw.zones, `${path}.zones`, (value, at): SurfaceZone => {
      const zone = object(value, ["id", "host", "channels", "markCapacity"], at, ["traffic"]);
      const host = object(zone.host, ["kind"], `${at}.host`, ["objectId", "regionId"]);
      return {
        id: text(zone.id, `${at}.id`),
        host:
          host.kind === "object"
            ? {
                kind: "object",
                objectId: decodeOpaqueId(host.objectId, "ObjectId", `${at}.host.objectId`),
              }
            : { kind: "region", regionId: text(host.regionId, `${at}.host.regionId`) },
        channels: list(zone.channels, `${at}.channels`, (entry, entryAt) => {
          const raw = object(entry, ["channel", "initial"], entryAt);
          return {
            channel: text(raw.channel, `${entryAt}.channel`),
            initial: integer(raw.initial, `${entryAt}.initial`),
          };
        }),
        markCapacity: integer(zone.markCapacity, `${at}.markCapacity`),
        ...(zone.traffic === undefined ? {} : { traffic: text(zone.traffic, `${at}.traffic`) }),
      };
    }),
    interactions: list(raw.interactions, `${path}.interactions`, (value, at) => {
      const interaction = object(value, ["id", "effects", "leavesMark"], at);
      if (typeof interaction.leavesMark !== "boolean")
        fail(`${at}.leavesMark`, "expected a boolean");
      return {
        id: text(interaction.id, `${at}.id`),
        leavesMark: interaction.leavesMark,
        effects: list(interaction.effects, `${at}.effects`, (effect, effectAt): SurfaceEffect => {
          const raw = object(effect, ["channel", "kind", "amount"], effectAt);
          if (raw.kind !== "add" && raw.kind !== "pickup" && raw.kind !== "deposit")
            fail(`${effectAt}.kind`, "expected add, pickup or deposit");
          return {
            channel: text(raw.channel, `${effectAt}.channel`),
            kind: raw.kind,
            amount: integer(raw.amount, `${effectAt}.amount`),
          };
        }),
      };
    }),
    ...(raw.senses === undefined
      ? {}
      : {
          senses: list(raw.senses, `${path}.senses`, (value, at) => {
            const entry = object(value, ["archetypeId", "modalities"], at);
            return {
              archetypeId: text(entry.archetypeId, `${at}.archetypeId`),
              modalities: list(entry.modalities, `${at}.modalities`, text) as SurfaceModality[],
            };
          }),
        }),
  };
  validateSurfacePolicy(policy);
  return policy;
}

function surfaceMark(input: unknown, path: string): SurfaceMark {
  const raw = object(input, ["actorId", "interactionId", "at", "intensity", "point"], path);
  const point = object(raw.point, ["u", "v"], `${path}.point`);
  return {
    actorId: decodeOpaqueId(raw.actorId, "ObjectId", `${path}.actorId`),
    interactionId: text(raw.interactionId, `${path}.interactionId`),
    at: decimal(raw.at, `${path}.at`) as SimTimeMs,
    intensity: integer(raw.intensity, `${path}.intensity`),
    point: { u: integer(point.u, `${path}.point.u`), v: integer(point.v, `${path}.point.v`) },
  };
}

function surfaceState(input: unknown, path: string): SurfaceState {
  const raw = object(input, ["zones", "carried"], path);
  const state: SurfaceState = {
    zones: list(raw.zones, `${path}.zones`, (value, at) => {
      const zone = object(value, ["zoneId", "channels", "marks"], at);
      return {
        zoneId: text(zone.zoneId, `${at}.zoneId`),
        channels: list(zone.channels, `${at}.channels`, (entry, entryAt) => {
          const channel = object(entry, ["channel", "value", "remainder", "settledAt"], entryAt);
          return {
            channel: text(channel.channel, `${entryAt}.channel`),
            value: integer(channel.value, `${entryAt}.value`),
            remainder: decimal(channel.remainder, `${entryAt}.remainder`),
            settledAt: decimal(channel.settledAt, `${entryAt}.settledAt`) as SimTimeMs,
          };
        }),
        marks: list(zone.marks, `${at}.marks`, surfaceMark),
      };
    }),
    carried: list(raw.carried, `${path}.carried`, (value, at): SurfaceCarried => {
      const entry = object(value, ["objectId", "channel", "amount"], at);
      return {
        objectId: decodeOpaqueId(entry.objectId, "ObjectId", `${at}.objectId`),
        channel: text(entry.channel, `${at}.channel`),
        amount: integer(entry.amount, `${at}.amount`),
      };
    }),
  };
  validateSurfaceState(state);
  return state;
}
