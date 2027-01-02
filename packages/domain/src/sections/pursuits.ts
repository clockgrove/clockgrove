import type { ObjectId, SimTimeMs, SpaceId, WorldPersonaId } from "@clockgrove/contracts";
import { z } from "zod";
import { DomainValidationError } from "../actor-process.js";
import { declare } from "../events/declaration.js";
import type { WorldSection } from "../section.js";
import { SPATIAL_MAX_TIME } from "../spatial/parse.js";
import { compareNames, validateOwnedPart } from "../state-checks.js";

/** The last place a character sensed the visitor it follows. */
// package-export
export interface Pursuit {
  readonly objectId: ObjectId;
  readonly cause: string;
  readonly visitorKey: string;
  readonly personaId: WorldPersonaId;
  readonly spaceId: SpaceId;
  readonly sense: "sight" | "light" | "sound" | "smell";
  readonly sourceId?: ObjectId;
  readonly nextAt: SimTimeMs | null;
  readonly status: "found" | "searching" | "lost";
}

type PursuitType = "pursuit.found" | "pursuit.tracked" | "pursuit.lost";

// package-export
export type PursuitEventData = {
  [Type in PursuitType]: Readonly<{ type: Type; payload: Pursuit & { readonly reason: string } }>;
}[PursuitType];

declare module "../section.js" {
  interface WorldSections {
    pursuits: { state: "pursuits"; command: "pursuits"; events: PursuitEventData };
  }
}
declare module "../world.js" {
  interface WorldState {
    readonly pursuits?: readonly Pursuit[];
  }
}

const id = z.string().min(1);
const pursuit = z
  .strictObject({
    objectId: id,
    cause: id,
    visitorKey: id,
    personaId: id,
    spaceId: id,
    sense: z.enum(["sight", "light", "sound", "smell"]),
    sourceId: id.optional(),
    nextAt: z.bigint().min(0n).max(SPATIAL_MAX_TIME).nullable(),
    status: z.enum(["found", "searching", "lost"]),
  })
  .refine((row) => (row.status === "searching") === (row.nextAt !== null));
const pursuits = z
  .array(pursuit)
  .refine((rows) =>
    rows.every((row, i) => i === 0 || compareNames(rows[i - 1]!.objectId, row.objectId) < 0),
  );

export const pursuitsSection: WorldSection<"pursuits"> = {
  id: "pursuits",
  state: {
    pursuits: {
      check(state) {
        validateOwnedPart(state.pursuits, pursuits.parse);
        checkDeadlines(state.pursuits!, state.simulationTime);
      },
      change(before, next) {
        if (next.pursuits !== before.pursuits) validateOwnedPart(next.pursuits, pursuits.parse);
        if (next.pursuits !== before.pursuits || next.simulationTime !== before.simulationTime)
          checkDeadlines(next.pursuits ?? [], next.simulationTime);
      },
    },
  },
  events: {
    "pursuit.found": declare(1, ["payload", "objectId"], null, null),
    "pursuit.tracked": declare(1, ["payload", "objectId"], null, null),
    "pursuit.lost": declare(1, ["payload", "objectId"], null, null),
  },
  reduce(state, event, advanced) {
    const { reason, ...observation } = event.payload;
    if (!id.safeParse(reason).success)
      throw new DomainValidationError("event.payload.reason", "missing pursuit reason");
    const others = (state.pursuits ?? []).filter((p) => p.objectId !== observation.objectId);
    return {
      ...advanced,
      pursuits: [...others, observation].sort((a, b) => compareNames(a.objectId, b.objectId)),
    };
  },
};

function checkDeadlines(rows: readonly Pursuit[], now: SimTimeMs): void {
  if (rows.some(({ nextAt }) => nextAt !== null && nextAt < now))
    throw new DomainValidationError("state.pursuits", "a pursuit step is overdue");
}
