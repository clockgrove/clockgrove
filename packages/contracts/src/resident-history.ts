import { type BrowserScope, decodeBrowserScope } from "./browser-protocol.js";
import { decodeBelievedDeed } from "./deeds.js";
import { decodeBeliefGuess } from "./guesses.js";
import { decodeOpaqueId, type ObjectId } from "./ids.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  freeze,
  literal,
  literalVersion,
  nonNegativeInteger,
  record,
  string,
  utcTimestamp,
} from "./validation.js";

export interface ResidentHistoryRequest extends BrowserScope {
  readonly version: 1;
  readonly actorId: ObjectId;
  readonly beforeSequence?: string;
}
export interface ResidentLifeEvent {
  readonly eventId: string;
  readonly commandId: string;
  readonly type: string;
  readonly simulationTime: string;
  readonly reason: string;
}
export interface ResidentArchive {
  readonly sessionId: string;
  readonly title: string;
  readonly state: "archived" | "locked";
  readonly createdAt: string;
  readonly updatedAt: string;
}
/** A recorded parent whose retained lineage entry the bounded lineage dropped. */
export interface ResidentEvictedParent {
  readonly actorId: ObjectId;
  readonly status: "evicted";
}
export interface ResidentHistory extends BrowserScope {
  readonly version: 1;
  readonly actorId: ObjectId;
  readonly revision: string;
  readonly simulationTime: string;
  readonly status: "alive" | "dead" | "not_configured";
  readonly lifecycle:
    | "withheld"
    | null
    | {
        readonly stage: string | null;
        readonly stageIndex: number;
        readonly bornAt: string;
        readonly generation: number;
      };
  readonly parentIds: readonly (ObjectId | ResidentEvictedParent)[];
  readonly household: null | {
    readonly householdId: string;
    readonly memberIds: readonly ObjectId[];
  };
  readonly events: readonly ResidentLifeEvent[];
  readonly beforeSequence: string | null;
  readonly archives: "withheld" | readonly ResidentArchive[];
}
const scopeKeys = ["tenantId", "worldId", "timelineId", "spaceId"];
function scope(v: Record<string, unknown>) {
  return decodeBrowserScope(Object.fromEntries(scopeKeys.map((key) => [key, v[key]])));
}
function decimal(value: unknown, path: string) {
  const text = string(value, path);
  if (!/^(?:0|[1-9][0-9]*)$/u.test(text))
    throw new ContractDecodeError(path, "expected unsigned decimal");
  return text;
}
function signedDecimal(value: unknown, path: string) {
  const text = string(value, path);
  if (!/^(?:0|-?[1-9][0-9]*)$/u.test(text))
    throw new ContractDecodeError(path, "expected signed decimal");
  return text;
}
export function decodeResidentHistoryRequest(value: unknown): ResidentHistoryRequest {
  const v = record(value, "residentHistoryRequest");
  exactKeys(v, ["version", ...scopeKeys, "actorId"], ["beforeSequence"], "residentHistoryRequest");
  literalVersion(v.version, 1, "residentHistoryRequest.version");
  return {
    version: 1,
    ...scope(v),
    actorId: decodeOpaqueId(v.actorId, "ObjectId"),
    ...(v.beforeSequence === undefined
      ? {}
      : { beforeSequence: decimal(v.beforeSequence, "beforeSequence") }),
  };
}
export function decodeResidentHistory(value: unknown): ResidentHistory {
  const v = record(value, "residentHistory");
  exactKeys(
    v,
    [
      "version",
      ...scopeKeys,
      "actorId",
      "revision",
      "simulationTime",
      "status",
      "lifecycle",
      "parentIds",
      "household",
      "events",
      "beforeSequence",
      "archives",
    ],
    [],
    "residentHistory",
  );
  literalVersion(v.version, 1, "residentHistory.version");
  let lifecycle: ResidentHistory["lifecycle"] = v.lifecycle === "withheld" ? "withheld" : null;
  if (v.lifecycle !== null && v.lifecycle !== "withheld") {
    const l = record(v.lifecycle, "lifecycle");
    exactKeys(l, ["stage", "stageIndex", "bornAt", "generation"], [], "lifecycle");
    lifecycle = {
      stage: l.stage === null ? null : string(l.stage, "stage"),
      stageIndex: nonNegativeInteger(l.stageIndex, "stageIndex"),
      bornAt: signedDecimal(l.bornAt, "bornAt"),
      generation: nonNegativeInteger(l.generation, "generation"),
    };
  }
  let household: ResidentHistory["household"] = null;
  if (v.household !== null) {
    const h = record(v.household, "household");
    exactKeys(h, ["householdId", "memberIds"], [], "household");
    household = {
      householdId: decodeOpaqueId(h.householdId, "ObjectId"),
      memberIds: array(h.memberIds, "memberIds", (id) => decodeOpaqueId(id, "ObjectId")),
    };
  }
  const events = array(v.events, "events", (value, path) => {
    const e = record(value, path);
    exactKeys(e, ["eventId", "commandId", "type", "simulationTime", "reason"], [], path);
    return {
      eventId: decodeOpaqueId(e.eventId, "EventId"),
      commandId: decodeOpaqueId(e.commandId, "CommandId"),
      type: literal(
        e.type,
        [
          "lifecycle.conceived",
          "lifecycle.gestation-milestone",
          "lifecycle.born",
          "lifecycle.stage-changed",
          "lifecycle.died",
          "lifecycle.successor-intended",
        ],
        path,
      ),
      simulationTime: decimal(e.simulationTime, path),
      reason: string(e.reason, path),
    };
  });
  if (events.length > 100) throw new ContractDecodeError("events", "history window exceeded");
  const archives =
    v.archives === "withheld"
      ? "withheld"
      : array(v.archives, "archives", (value, path) => {
          const a = record(value, path);
          exactKeys(a, ["sessionId", "title", "state", "createdAt", "updatedAt"], [], path);
          return {
            sessionId: decodeOpaqueId(a.sessionId, "SessionId"),
            title: a.title === "" ? "" : string(a.title, path),
            state: literal(a.state, ["archived", "locked"] as const, path),
            createdAt: utcTimestamp(a.createdAt, path),
            updatedAt: utcTimestamp(a.updatedAt, path),
          };
        });
  return {
    version: 1,
    ...scope(v),
    actorId: decodeOpaqueId(v.actorId, "ObjectId"),
    revision: decimal(v.revision, "revision"),
    simulationTime: decimal(v.simulationTime, "simulationTime"),
    status: literal(v.status, ["alive", "dead", "not_configured"] as const, "status"),
    lifecycle,
    parentIds: array(v.parentIds, "parentIds", (value, path) => {
      if (typeof value === "string") return decodeOpaqueId(value, "ObjectId");
      const parent = record(value, path);
      exactKeys(parent, ["actorId", "status"], [], path);
      return {
        actorId: decodeOpaqueId(parent.actorId, "ObjectId"),
        status: literal(parent.status, ["evicted"] as const, path),
      };
    }),
    household,
    events,
    beforeSequence: v.beforeSequence === null ? null : decimal(v.beforeSequence, "beforeSequence"),
    archives,
  };
}

export type ResidentBeliefs = ReturnType<typeof decodeResidentBeliefs>;
export function decodeResidentBeliefs(value: unknown) {
  const path = "residentBeliefs";
  const v = record(value, path);
  exactKeys(v, ["version", ...scopeKeys, "actorId", "beliefs", "regard"], [], path);
  literalVersion(v.version, 1, path);
  const actorId = decodeOpaqueId(v.actorId, "ObjectId");
  return freeze({
    version: 1 as const,
    ...scope(v),
    actorId,
    beliefs: array(v.beliefs, "beliefs", (item, p) => {
      const b = record(item, p);
      exactKeys(b, ["revision", "words", "perceptions"], [], p);
      const r = record(b.revision, p);
      exactKeys(
        r,
        [
          "beliefId",
          "revision",
          "status",
          "confidence",
          "evidence",
          "episodeId",
          "proposition",
          "acquisition",
        ],
        ["deed", "guess"],
        p,
      );
      const prop = record(r.proposition, p);
      const revision = {
        beliefId: string(r.beliefId, p),
        revision: nonNegativeInteger(r.revision, p),
        confidence: nonNegativeInteger(r.confidence, p),
        status: string(r.status, p),
        evidence: literal(r.evidence, ["supports", "contradicts"] as const, p),
        acquisition: string(r.acquisition, p),
        episodeId: string(r.episodeId, p),
        proposition: {
          subject: string(prop.subject, p),
          relation: string(prop.relation, p),
          object: string(prop.object, p),
        },
        ...(r.deed !== undefined && { deed: decodeBelievedDeed(r.deed, p) }),
        ...(r.guess !== undefined && { guess: decodeBeliefGuess(r.guess, p) }),
      };
      return {
        revision,
        words: string(b.words, p + ".words"),
        perceptions: array(b.perceptions, p + ".perceptions", (item, key) => {
          const source = record(item, key);
          exactKeys(source, ["eventId", "eventType", "modality"], [], key);
          return {
            eventId: string(source.eventId, key),
            eventType: string(source.eventType, key),
            modality: string(source.modality, key),
          };
        }),
      };
    }),
    regard: array(v.regard, "regard", (item, p) => {
      const r = record(item, p);
      exactKeys(
        r,
        [
          "personId",
          "name",
          "trust",
          "affection",
          "fear",
          "familiarity",
          "distrust",
          "response",
          "wrongs",
          "kindnesses",
        ],
        [],
        p,
      );
      return {
        personId: string(r.personId, p),
        name: string(r.name, p),
        trust: nonNegativeInteger(r.trust, p),
        affection: nonNegativeInteger(r.affection, p),
        fear: nonNegativeInteger(r.fear, p),
        familiarity: nonNegativeInteger(r.familiarity, p),
        distrust: nonNegativeInteger(r.distrust, p),
        response: literal(r.response, ["welcome", "question", "avoid", "refuse"] as const, p),
        wrongs: array(r.wrongs, p, string),
        kindnesses: array(r.kindnesses, p, string),
      };
    }),
  });
}
