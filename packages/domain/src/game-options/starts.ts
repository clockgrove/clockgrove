import { z } from "zod";
import { DomainValidationError } from "../actor-process.js";
import {
  count,
  distinct,
  type GameOption,
  type GamePerson,
  id,
  ids,
  MAX_GAME_PLAYERS,
  personFields,
} from "../game-option.js";
import type { HoldingPiece } from "../private-holdings.js";

// package-export
export interface PlayerStart {
  readonly id: string;
  readonly body?: string;
  readonly place?: string;
  readonly held?: readonly string[];
  /** Whole stocks, each with the quantity the pack expects to hand over. */
  readonly amounts?: readonly { readonly thing: string; readonly quantity: number }[];
  readonly knowHow?: readonly string[];
  readonly beliefs?: readonly string[];
  readonly holding?: HoldingPiece;
}

const assignment = z.strictObject({
  by: z.strictObject(personFields),
  needs: z.boolean().optional(),
  start: z.strictObject({
    id,
    body: id.optional(),
    place: id.optional(),
    held: z.array(id).optional(),
    amounts: z.array(z.strictObject({ thing: id, quantity: count.min(1) })).optional(),
    knowHow: ids(MAX_GAME_PLAYERS).optional(),
    beliefs: ids(MAX_GAME_PLAYERS).optional(),
    holding: z.strictObject({ id, name: id, description: id.optional() }).optional(),
  }),
});
const assignedStart = assignment.extend({
  action: z.literal("assigned-start"),
  gameId: id,
});
/** Only physical changes cross into rule replay. Receipts omit them. */
export const placement = z.strictObject({ spaceId: id, frameId: id, items: z.array(id) });
export type StartPlacement = z.infer<typeof placement>;
export type AssignedStart = Omit<z.infer<typeof assignedStart>, "start"> & {
  readonly start: PlayerStart;
};

/** The private assignment shares visitor.holding with ordinary deck facts. */
export function assignedStartOf(payload: unknown): AssignedStart | undefined {
  if (
    typeof payload !== "object" ||
    !payload ||
    !("action" in payload) ||
    payload.action !== "assigned-start"
  )
    return;
  const parsed = assignedStart.safeParse(payload);
  if (!parsed.success) throw new DomainValidationError("visitor.holding", "invalid player start");
  return parsed.data as AssignedStart;
}

declare module "../games.js" {
  interface GameStart {
    readonly placement?: StartPlacement;
  }
  interface OpenGame {
    readonly assignments?: readonly {
      readonly by: GamePerson;
      readonly needs?: boolean;
      readonly start: PlayerStart;
    }[];
  }
  interface GameDeclaration {
    readonly starts?: {
      readonly invitedBody?: string;
      readonly roleBodies?: readonly { readonly role: string; readonly body: string }[];
      readonly allocation:
        | { readonly by: "choice" | "order" }
        | { readonly by: "seeded"; readonly stream: string };
      readonly initial: readonly PlayerStart[];
      readonly late: { readonly refuse: string } | { readonly reserved: readonly PlayerStart[] };
    };
  }
}

const CODE = "INVALID_POLICY";

export const option: GameOption = {
  keys: ["starts"],
  start: { placement: placement.optional() },
  // Seats may be vacated. Keep both seat-sized lists (initial and reserved) until close.
  open: {
    assignments: distinct(assignment, MAX_GAME_PLAYERS * 2, (row) => row.start.id).optional(),
  },
  reader({
    record,
    text,
    told,
    each,
    whole,
    oneOf,
    isRecord,
    distinct,
    space,
    thing,
    things,
    fail,
  }) {
    // Different games can run together. Each physical thing can fund just one start.
    const allocated = new Set<string>();
    function stock(value: unknown, at: string) {
      const id = thing(value, at);
      if (allocated.has(id)) fail(CODE, at, "already allocated to a start");
      allocated.add(id);
      return id;
    }
    return ({ raw, at, players }, { start, atOnce }) => {
      if (raw.starts === undefined) return {};
      const path = `${at}.starts`;
      if (start.on !== "players") fail(CODE, path, "expected a game started by players");
      const input = record(
        raw.starts,
        path,
        ["allocation", "initial", "late"],
        ["roleBodies", "invitedBody"],
      );
      const roleBodies =
        input.roleBodies === undefined
          ? undefined
          : each(input.roleBodies, path + ".roleBodies", MAX_GAME_PLAYERS, (value, at) => {
              const rule = record(value, at, ["role", "body"]);
              return {
                role: text(rule.role, at + ".role", CODE),
                body: text(rule.body, at + ".body", CODE),
              };
            });
      if (roleBodies)
        distinct(
          roleBodies.map((row) => row.role),
          path + ".roleBodies",
        );
      const how = `${path}.allocation`;
      const by = oneOf(isRecord(input.allocation) ? input.allocation.by : undefined, `${how}.by`, [
        "choice",
        "order",
        "seeded",
      ]);
      const rule = record(input.allocation, how, by === "seeded" ? ["by", "stream"] : ["by"]);
      const allocation =
        by === "seeded" ? { by, stream: text(rule.stream, `${how}.stream`, CODE) } : { by };
      const read = (value: unknown, where: string): PlayerStart => {
        const row = record(
          value,
          where,
          ["id"],
          ["body", "place", "held", "amounts", "knowHow", "beliefs", "holding"],
        );
        if (atOnce !== 1 && (row.held !== undefined || row.amounts !== undefined))
          fail(CODE, `${at}.atOnce`, "only one game may allocate the same things");
        // Keep private lists short, like the list of seats. Know-how is also checked against the policy.
        function lines(key: "knowHow" | "beliefs") {
          const field = `${where}.${key}`;
          const values = each(row[key], field, MAX_GAME_PLAYERS, told);
          distinct(values, field);
          return values;
        }
        function amount(value: unknown, inner: string) {
          const item = record(value, inner, ["thing", "quantity"]);
          return {
            thing: stock(item.thing, `${inner}.thing`),
            quantity: whole(item.quantity, `${inner}.quantity`, 1),
          };
        }
        function holding() {
          const field = `${where}.holding`;
          const piece = record(row.holding, field, ["id", "name"], ["description"]);
          return {
            id: text(piece.id, `${field}.id`, CODE),
            name: told(piece.name, `${field}.name`),
            ...(piece.description !== undefined && {
              description: told(piece.description, `${field}.description`),
            }),
          };
        }
        return {
          id: text(row.id, `${where}.id`, CODE),
          ...(row.body !== undefined && { body: text(row.body, `${where}.body`, CODE) }),
          ...(row.place !== undefined && { place: space(row.place, `${where}.place`) }),
          ...(row.held !== undefined && {
            held: each(row.held, `${where}.held`, things.size, stock),
          }),
          ...(row.amounts !== undefined && {
            amounts: each(row.amounts, `${where}.amounts`, things.size, amount),
          }),
          ...(row.knowHow !== undefined && { knowHow: lines("knowHow") }),
          ...(row.beliefs !== undefined && { beliefs: lines("beliefs") }),
          ...(row.holding !== undefined && { holding: holding() }),
        };
      };
      const initial = each(input.initial, `${path}.initial`, players.max, read);
      if (initial.length < players.min)
        fail(CODE, `${path}.initial`, "expected enough starts to begin play");
      const latePath = `${path}.late`;
      const refuses = isRecord(input.late) && Object.hasOwn(input.late, "refuse");
      const later = record(input.late, latePath, [refuses ? "refuse" : "reserved"]);
      const late = refuses
        ? { refuse: told(later.refuse, `${latePath}.refuse`) }
        : {
            reserved: each(later.reserved, `${latePath}.reserved`, players.max - players.min, read),
          };
      const all = initial.concat(late.reserved ?? []);
      distinct(
        all.map(({ id }) => id),
        path,
      );
      distinct(
        all.flatMap(({ holding }) => (holding ? [holding.id] : [])),
        path,
      );
      return {
        starts: {
          allocation,
          initial,
          late,
          ...(roleBodies && { roleBodies }),
          ...(input.invitedBody !== undefined && {
            invitedBody: text(input.invitedBody, path + ".invitedBody", CODE),
          }),
        },
      };
    };
  },
};
