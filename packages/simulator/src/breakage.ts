import { FACT_SIZES } from "@clockgrove/domain";
import { type ConditionStep, type Matter, type PieceSpec, piecesOf } from "@clockgrove/kernel";

export { shares } from "@clockgrove/kernel";

type Size = (typeof FACT_SIZES)[number];

/** A thing whose condition, mass or wear changed in play. */
export interface LiveThing {
  readonly step: ConditionStep;
  readonly mended?: true;
  readonly mass: number;
  /** Uses as a tool, for wear. */
  readonly uses: number;
}

/** One change to a thing or a body, citing the journal position of the act that caused it. */
export interface DamageChange {
  readonly cause: number;
  /** The acting visitor's guest id, or whoever set the fire; none for a fire the author set. */
  readonly by?: string;
  readonly act: string;
  /** A thing's pack id, or a visitor's person handle for a body. */
  readonly thing: string;
  readonly how: "blow" | "fall" | "load" | "wear" | "mend" | "restore" | "fire" | "collapse";
  readonly from: string;
  readonly to: string;
  /** What a break left in the thing's place, and what spilled from inside it. */
  readonly pieces?: readonly string[];
  readonly spilled?: readonly string[];
  /** The thing a mend used up. */
  readonly used?: string;
  /** In a collapse: the thing whose change came just before this one; absent for the act's own. */
  readonly after?: string;
  /** For a part that fell: the part it came to rest on (absent: the ground), and its place. */
  readonly on?: string;
  readonly place?: string;
}

/**
 * A broken thing as it was just before it broke, so the world's owner can put it back: with its
 * claim and the visitors its claimer allowed, which it keeps while broken and gets back.
 */
export interface Wreck<Entity> {
  readonly entity: Entity;
  readonly live?: LiveThing;
  readonly pieces: readonly string[];
  /** It burned: it lies there as ash, with no pieces. */
  readonly ash?: true;
  readonly claim?: string;
  readonly allowed?: readonly string[];
}

/** What play has done to things: kept on each turn, rebuilt from the journal. */
export interface DamageBook<Entity> {
  readonly live: ReadonlyMap<string, LiveThing>;
  /** A barred thing and the thing barring it. */
  readonly bars: ReadonlyMap<string, string>;
  /** A claimed thing and its claimer's guest id; pieces keep their whole's claim. */
  readonly claims: ReadonlyMap<string, string>;
  /** The visitors a claimer let damage the thing. */
  readonly allowed: ReadonlyMap<string, readonly string[]>;
  readonly bodies: ReadonlyMap<string, "bruised" | "hurt">;
  readonly wrecks: ReadonlyMap<string, Wreck<Entity>>;
  /** The structure's parts that fell, each as it stood; they stay down until put back. */
  readonly fallen: ReadonlyMap<string, Entity>;
  readonly changes: readonly DamageChange[];
}

export function emptyBook<Entity>(): DamageBook<Entity> {
  return {
    live: new Map(),
    bars: new Map(),
    claims: new Map(),
    allowed: new Map(),
    bodies: new Map(),
    wrecks: new Map(),
    fallen: new Map(),
    changes: [],
  };
}

interface FactEntry {
  readonly subject: string;
  readonly fact: string;
  readonly status: "proposed" | "confirmed" | "sealed";
  readonly value?: number | string | readonly string[];
  readonly secret?: true;
}

/**
 * Every piece each thing with a mass and a material could break into, down to `PIECE_DEPTH`, as
 * pack entities and facts the game holds from the start; a piece is in the world only once its
 * whole breaks.
 */
export function derivePieces<F extends FactEntry>(
  entities: readonly { readonly id: string; readonly name: string }[],
  facts: readonly F[],
  /** Things that never break, such as the game's characters, whose ids are still taken. */
  skip: ReadonlySet<string> = new Set(),
) {
  const entry = (subject: string, fact: string) =>
    facts.find((entry) => entry.subject === subject && entry.fact === fact);
  const value = (subject: string, fact: string) => entry(subject, fact)?.value;
  const pieces = new Map<string, PieceSpec[]>();
  const added: PieceSpec[] = [];
  const taken = new Set(entities.map(({ id }) => id));
  // A piece keeps its whole's secrets: what was hidden of the whole is hidden of its pieces.
  const secret = new Map<string, ReadonlySet<string>>();
  const split = (
    thing: Matter & { readonly id: string; readonly name: string; readonly size?: Size },
    depth: number,
  ) => {
    const made = piecesOf(thing, depth, taken);
    pieces.set(thing.id, made);
    for (const piece of made) {
      taken.add(piece.id);
      secret.set(piece.id, secret.get(thing.id)!);
    }
    for (const piece of made) {
      added.push(piece);
      if (!piece.heap) split(piece, depth + 1);
    }
  };
  for (const { id, name } of entities) {
    if (skip.has(id)) continue;
    const mass = value(id, "mass");
    const material = value(id, "material");
    if (typeof mass !== "number" || typeof material !== "string") continue;
    const size = value(id, "size");
    secret.set(
      id,
      new Set(["condition", "mass", "material", "size"].filter((fact) => entry(id, fact)?.secret)),
    );
    split({ id, name, mass, material, ...(isSize(size) && { size }) }, 0);
  }
  const records = added.flatMap((piece): FactEntry[] => {
    const hidden = secret.get(piece.id)!;
    const record = (fact: string, value: number | string): FactEntry => ({
      subject: piece.id,
      fact,
      status: "confirmed",
      value,
      ...(hidden.has(fact) && { secret: true as const }),
    });
    return [
      ...(piece.heap ? [] : [record("condition", "whole")]),
      record("mass", piece.mass),
      record("material", piece.material),
      ...(piece.size ? [record("size", piece.size)] : []),
    ];
  });
  return { pieces, added, records };
}

const isSize = (value: unknown): value is Size =>
  typeof value === "string" && (FACT_SIZES as readonly string[]).includes(value);
