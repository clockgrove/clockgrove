import { type BrowserScope, decodeBrowserScope } from "./browser-protocol.js";
import { decodeOpaqueId, type EventId, type ObjectId } from "./ids.js";
import { decodePrivacyCategory, type PrivacyCategory } from "./privacy.js";
import { decodeReplySources, type ReplySource } from "./reply-sources.js";
import type { InteractionMode } from "./scene-interactions.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  literal,
  optional,
  record,
  string,
  unsignedDecimal,
} from "./validation.js";

export type AnswerCitation = {
  readonly privacyClass: PrivacyCategory;
} & (
  | { readonly kind: "journal_event"; readonly eventId: EventId }
  | {
      readonly kind: "state_fact";
      readonly objectId: ObjectId;
      readonly path: string;
      readonly revision: bigint;
    }
);

/** Evidence describes what an answer used; it never authorizes reading that evidence. */
export interface AnswerGrounding {
  readonly mode: InteractionMode;
  readonly groundedRevision: bigint;
  readonly citations: readonly AnswerCitation[];
  readonly uncertainty: "none" | "uncertain" | "unknown" | "withheld";
  readonly sessionScope: {
    readonly scope: BrowserScope;
    readonly sessionId: string | null;
  };
  /** How the character knows each thing its answer says about the world; absent when it says none. */
  readonly sources?: readonly ReplySource[];
}

function decodeAnswerCitation(value: unknown, path: string): AnswerCitation {
  const v = record(value, path);
  const kind = literal(v.kind, ["journal_event", "state_fact"], `${path}.kind`);
  const privacyClass = decodePrivacyCategory(v.privacyClass, `${path}.privacyClass`);
  if (kind === "journal_event") {
    exactKeys(v, ["kind", "privacyClass", "eventId"], [], path);
    return Object.freeze({
      kind,
      privacyClass,
      eventId: decodeOpaqueId(v.eventId, "EventId", `${path}.eventId`),
    });
  }
  exactKeys(v, ["kind", "privacyClass", "objectId", "path", "revision"], [], path);
  return Object.freeze({
    kind,
    privacyClass,
    objectId: decodeOpaqueId(v.objectId, "ObjectId", `${path}.objectId`),
    path: string(v.path, `${path}.path`),
    revision: unsignedDecimal(v.revision, `${path}.revision`),
  });
}

export function decodeAnswerGrounding(value: unknown, path = "answerGrounding"): AnswerGrounding {
  const v = record(value, path);
  exactKeys(
    v,
    ["mode", "groundedRevision", "citations", "uncertainty", "sessionScope"],
    ["sources"],
    path,
  );
  const mode = literal(
    v.mode,
    ["inspectable", "reactive", "cognitive", "interpreted", "canonical"],
    `${path}.mode`,
  );
  const citations = array(v.citations, `${path}.citations`, decodeAnswerCitation);
  if (
    mode === "interpreted" &&
    citations.some((citation) => citation.privacyClass === "private_cognition")
  ) {
    throw new ContractDecodeError(
      `${path}.citations`,
      "interpreted answers cannot cite private cognition",
    );
  }
  const sources = optional(v, "sources", decodeReplySources, path);
  if (sources !== undefined && mode !== "cognitive" && mode !== "interpreted")
    throw new ContractDecodeError(`${path}.sources`, "only a spoken answer names its sources");
  const session = record(v.sessionScope, `${path}.sessionScope`);
  exactKeys(session, ["scope", "sessionId"], [], `${path}.sessionScope`);
  return Object.freeze({
    mode,
    groundedRevision: unsignedDecimal(v.groundedRevision, `${path}.groundedRevision`),
    citations: Object.freeze(citations),
    uncertainty: literal(
      v.uncertainty,
      ["none", "uncertain", "unknown", "withheld"],
      `${path}.uncertainty`,
    ),
    sessionScope: Object.freeze({
      scope: decodeBrowserScope(session.scope),
      sessionId:
        session.sessionId === null
          ? null
          : string(session.sessionId, `${path}.sessionScope.sessionId`),
    }),
    ...(sources === undefined ? {} : { sources }),
  });
}
