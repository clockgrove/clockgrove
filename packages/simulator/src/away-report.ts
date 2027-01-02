import { materialWorldEvent, type WorldClaim } from "@clockgrove/domain";

/** The fields of a committed journal event the report reads; a `WorldEvent` satisfies it. */
export interface AwayReportEvent {
  readonly type: string;
  readonly payload: unknown;
  readonly simulationTime: bigint;
}

export interface PlotAwayReportInput {
  readonly events: readonly AwayReportEvent[];
  readonly objectIds: readonly string[];
  /** Exclusive lower bound in simulation milliseconds. */
  readonly since: bigint;
  /** Inclusive upper bound in simulation milliseconds. */
  readonly until: bigint;
  readonly names?: Readonly<Record<string, string>>;
  /** The id of the player reading the report, written as "you" ("You" at a sentence's start). */
  readonly reader?: string;
  /** The claim on the plot, when it lapses untended: from its warning on, the last line says when. */
  readonly claim?: WorldClaim | undefined;
}

export interface PlotAwayReport {
  readonly lines: readonly string[];
  readonly eventCount: number;
}

const DAY_MS = 86_400_000n;
const HOUR_MS = 3_600_000n;
const MINUTE_MS = 60_000n;

/** A world time as a report's line begins with it. */
export function reportTime(time: bigint): string {
  const day = time / DAY_MS + 1n;
  const into = time % DAY_MS;
  const pad = (value: bigint): string => String(value).padStart(2, "0");
  return `Day ${day} ${pad(into / HOUR_MS)}:${pad((into % HOUR_MS) / MINUTE_MS)}`;
}

/** What the holder of `place` is told from the claim's warning time on; undefined before it. */
export function lapseNotice(claim: WorldClaim, place: string, now: bigint): string | undefined {
  return now < claim.warnAt
    ? undefined
    : `The claim on ${place} lapses at ${reportTime(claim.deadline)} unless it is tended.`;
}

/** A payload field that references a plot or an object: `plotId`, `plantId`, `objectId`, `…ObjectId`. */
function referenceField(key: string): boolean {
  return key === "plotId" || key === "plantId" || key === "objectId" || key.endsWith("ObjectId");
}

/**
 * The first id in `ids` that a plot or object reference field of `value` names, at any depth. Free
 * text and other identifiers (a trade id, a command key) never match, whatever they hold.
 */
function firstMatch(value: unknown, ids: ReadonlySet<string>): string | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  for (const [key, nested] of Object.entries(value)) {
    if (typeof nested === "string") {
      if (referenceField(key) && ids.has(nested)) return nested;
      continue;
    }
    const found = firstMatch(nested, ids);
    if (found !== undefined) return found;
  }
  return undefined;
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null
    ? (value as Readonly<Record<string, unknown>>)[key]
    : undefined;
}

function count(value: unknown): string | undefined {
  const quantity = typeof value === "object" ? field(value, "quantity") : value;
  return typeof quantity === "number" || typeof quantity === "bigint"
    ? String(quantity)
    : undefined;
}

function sentence(event: AwayReportEvent, match: string, name: (id: unknown) => string): string {
  const p = event.payload;
  const kind = typeof field(p, "kind") === "string" ? (field(p, "kind") as string) : "food";
  /** One side of a trade: an amount, or a whole thing by its name. */
  const side = (key: "give" | "want") => {
    const goods = field(p, key);
    return typeof field(goods, "objectId") === "string" && field(goods, "kind") === undefined
      ? name(field(goods, "objectId"))
      : `${count(field(goods, "quantity")) ?? "some"} ${String(field(goods, "kind") ?? "food")}`;
  };
  switch (event.type) {
    case "growth.stage-changed": {
      const plant = name(field(p, "objectId") ?? match);
      const spoiled = count(field(p, "spoiled"));
      if (spoiled !== undefined) return `${plant} spoiled; ${spoiled} ${kind} was lost.`;
      const yielded = count(field(p, "yield"));
      if (yielded !== undefined) return `${plant} ripened, yielding ${yielded} ${kind}.`;
      return `${plant} reached ${String(field(p, "stageName") ?? "a new stage")}.`;
    }
    case "plot.watered": {
      const amount = count(field(p, "quantity"));
      return `${name(field(p, "actorId"))} watered ${name(field(p, "plotId") ?? match)}${
        amount === undefined ? "" : ` with ${amount} water`
      }.`;
    }
    case "plot.claimed":
      return `${name(field(p, "actorId"))} claimed ${name(field(p, "plotId") ?? match)}.`;
    case "plot.released":
      return `${name(field(p, "actorId"))} gave up ${name(field(p, "plotId") ?? match)}.${
        field(p, "standing") === "restarts" ? " Its crop began again." : ""
      }`;
    case "claim.lapsed": {
      const tended = field(p, "tendedAt");
      const lost = count(field(p, "lost"));
      return `The claim on ${name(field(p, "plotId") ?? match)} lapsed; it was last tended ${
        typeof tended === "bigint" ? `on ${reportTime(tended)}` : "long ago"
      }.${
        field(p, "standing") !== "restarts"
          ? ""
          : ` Its crop began again${lost === undefined ? "" : `, and ${lost} food was lost`}.`
      }`;
    }
    case "plot.planted":
      return `${name(field(p, "actorId"))} planted ${name(field(p, "plotId") ?? match)} again.`;
    case "plot.cleared":
      return `${name(field(p, "actorId"))} cleared ${name(field(p, "plotId") ?? match)}.`;
    case "plot.seeds-gathered":
      return `${name(field(p, "actorId"))} gathered ${count(field(p, "quantity")) ?? "some"} seed from ${name(field(p, "plotId") ?? match)}.`;
    case "plot.granted": {
      const uses = field(p, "uses");
      const list = Array.isArray(uses) ? uses.map(String) : [];
      const [actor, grantee, plot] = [
        name(field(p, "actorId")),
        name(field(p, "granteeActorId")),
        name(field(p, "plotId") ?? match),
      ];
      return list.length === 0
        ? `${actor} revoked ${grantee}'s use of ${plot}.`
        : `${actor} allowed ${grantee} to ${list.join(" and ")} ${plot}.`;
    }
    case "resource.transferred": {
      const moved = `${count(field(p, "quantity")) ?? "Some"} ${kind}`;
      const route = `from ${name(field(p, "fromObjectId"))} to ${name(field(p, "toObjectId"))}`;
      const actor = field(p, "actorId");
      return actor === undefined
        ? `${moved} moved ${route}.`
        : `${name(actor)} moved ${moved} ${route}.`;
    }
    case "trade.settled":
      return `${name(field(p, "actorId"))} traded with ${name(field(p, "offererActorId") ?? field(p, "offererPersonaId"))}.`;
    case "trade.offered": {
      const to = name(field(p, "toActorId") ?? field(p, "toPersonaId"));
      return `${name(field(p, "actorId"))} offered ${to} ${side("give")} for ${side("want")}.`;
    }
    case "trade.lapsed": {
      const party = (key: "from" | "to") =>
        name(field(field(p, key), "objectId") ?? field(field(p, key), "personaId"));
      return `The offer ${party("from")} made ${party("to")}, ${side("give")} for ${side("want")}, lapsed.`;
    }
    case "trade.declined":
      return `${name(field(p, "actorId"))} declined a trade offered by ${name(field(p, "offererActorId") ?? field(p, "offererPersonaId"))}.`;
    case "resource.boundary-paid":
      return `${name(field(p, "actorId"))} was paid ${count(field(p, "quantity")) ?? "some"} ${kind} at ${String(field(p, "boundaryName"))}.`;
    case "resource.weather-integrated":
      return `${name(field(p, "objectId") ?? match)} collected ${String(field(p, "collected"))} water from rain.`;
    default:
      return `${event.type} touched ${name(match)}.`;
  }
}

/**
 * What happened to a player's plot objects in `(since, until]`: one line per material journal
 * event whose plot or object reference fields name any of `objectIds`, in journal order, then the
 * claim's lapse notice once it is due. Pure and deterministic.
 */
export function plotAwayReport(input: PlotAwayReportInput): PlotAwayReport {
  const ids = new Set(input.objectIds);
  const names = input.names ?? {};
  const name = (id: unknown): string =>
    typeof id === "string"
      ? id === input.reader
        ? "you"
        : Object.hasOwn(names, id)
          ? (names[id] as string)
          : id
      : "Someone";
  const lines: string[] = [];
  for (const event of input.events) {
    if (event.simulationTime <= input.since || event.simulationTime > input.until) continue;
    // A choice to work, and the tending a `claim.tended` records, follow or lead an act with its own line.
    if (event.type === "routine.selected" || event.type === "claim.tended") continue;
    if (!materialWorldEvent(event)) continue;
    if (
      event.type === "resource.weather-integrated" &&
      !(Number(field(event.payload, "collected")) > 0)
    )
      continue;
    const match = firstMatch(event.payload, ids);
    if (match === undefined) continue;
    const said = sentence(event, match, name);
    const text = said.startsWith("you ") ? `Y${said.slice(1)}` : said;
    lines.push(`${reportTime(event.simulationTime)} ${text}`);
  }
  const eventCount = lines.length;
  const notice = input.claim && lapseNotice(input.claim, name(input.claim.id), input.until);
  if (notice !== undefined) lines.push(notice);
  return Object.freeze({ lines: Object.freeze(lines), eventCount });
}
