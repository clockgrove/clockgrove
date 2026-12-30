import { TokenRefusedError, type VerifiedExternalIdentity } from "@clockgrove/application";
import { AnswerHistory, decodeAnswer } from "@clockgrove/client";
import {
  CLIENT_PRESENTS,
  ContractDecodeError,
  decodeCanonicalNode,
  decodeGameMediaSettingsRequest,
  decodeOpaqueId,
  decodeRunInspectRequest,
  encodeCanonicalNode,
  exactKeys,
  literal,
  type MediaKind,
  type Narrator,
  type RunInspectRequest,
  type RunWalk,
  record,
} from "@clockgrove/contracts";
import {
  HELP_KINDS,
  type HelpKind,
  type LiveDecisionRecord,
  perceivedWords,
  sha256Hex,
  visitorHandle,
} from "@clockgrove/kernel";
import { currentTrace, freshTraceId, withTrace } from "@clockgrove/persistence";
import {
  authoredMedia,
  authoredShown,
  type CaveChooser,
  type CharacterAnswer,
  type CharacterTalkRequest,
  createPrivateGameWorld,
  type DealStart,
  type GameAction,
  type GameAnswer,
  type GameEvent,
  type GameIssuer,
  type HintScreen,
  type HintVerdict,
  journaledAction,
  ownJournal,
  type PlayableGameSession,
  type PrivateGameDefinition,
  type RefereeMenu,
  type RefereeRuling,
} from "@clockgrove/simulator";
import { base64url, jwtVerify, SignJWT } from "jose";
import { now } from "./clock.js";
import {
  type EngineEnvironment,
  type EngineHost,
  engineSpan,
  observePrivateCalls,
} from "./engine-telemetry.js";
import { observation as observed } from "./first-moves.js";
import { guestRecap, guestWhy, previewHint, statedGoal } from "./guest-game-reads.js";
import {
  PERSONAL_DETAILS_HEADER,
  type PersonalDetailsPort,
  type PersonalDetailsSpace,
  personalDetailsDoor,
  personalDetailsSeen,
} from "./personal-details.js";
import {
  carriesAsset,
  MEDIUM_KINDS,
  OPEN_WITHIN_S,
  readMediaSettings,
  sendFields,
} from "./player-media-intake.js";
import { callNote, callRecord, completion, page, promptEntry } from "./private-game-calls.js";
import {
  answerGameMedia,
  gameMediaRoute,
  openGameMedia,
  type PrivateGameMedia,
} from "./private-game-media.js";
import { NEWS_KINDS, offeredNews, parseNewsChange } from "./private-game-news.js";
import {
  changedAnswer,
  type GameStore,
  type GuestActionStep,
  jsonAnswer,
  microdollars,
} from "./private-game-store.js";
import {
  gameJournal,
  playerAnswer,
  playerHint,
  playerRefusal,
  playerScore,
  redactJournal,
  redactPerception,
  scorePoints,
} from "./private-game-view.js";
import { withRequestTrace } from "./request-trace.js";
import {
  authoredSensitiveValues,
  SENSITIVE_TEXT_STATUS,
  screenSensitiveText,
  sensitiveTextRefusal,
  stringLeaves,
} from "./sensitive-text.js";
import {
  composeIssuerPorts,
  type IdentityLinkResolver,
  type IssuedToken,
  type TrustedIssuerSetting,
  TrustedIssuers,
} from "./trusted-issuers.js";
import type { RuntimeScope } from "./types.js";
import { availableMedia, type WorldMedia, worldTurn } from "./world-media.js";

const rules = new Map(
  Object.entries({
    won: "Winning ends play",
    "turn-limit": "Active turn limit",
    "not-joined": "Visitor membership",
    "unknown-space": "Known visitor space",
    "no-exit": "Exit from the current room",
    "too-dark": "Exit visibility",
    "entry-denied": "Destination entry policy",
    "unknown-target": "Unique visible target",
    group: "Individual discovery",
    "not-light": "Light source required",
    "light-unchanged": "Light state change",
    "policy-denied": "Visitor action policy",
    "state-condition": "State change conditions",
    unavailable: "Local movable object required",
    anchored: "Fixed object",
    "space-only": "Room boundary",
    "invalid-crossing": "Inventory crossing",
    "wrong-placement": "Current object placement",
    "not-held": "Possession required",
    inaccessible: "Container access",
    full: "Container capacity",
    "unknown-use": "Supported use",
    "same-object": "Distinct tool and target",
    "tool-unreachable": "Tool reach",
    "target-unreachable": "Target reach",
    "tool-unsupported": "Tool capability",
    "target-unsupported": "Target capability",
    "missing-physics": "Physical properties required",
    unusable: "Object condition",
    "already-opened": "Closed target required",
    "unknown-character": "Known character",
    "not-present": "Character present",
    declined: "Character accepts the gift or the ask",
    guarded: "A thing no character guards",
    "board-changed": "Unchanged game during a character's choice",
    confirm: "Confirmation of a fatal action",
    "no-effect": "Supported referee effect",
    "referee-off": "Referee availability",
    "referee-budget": "Referee spending cap",
    "referee-unavailable": "Referee decision",
    "shared-game": "Undo and starting over end once someone joins",
    fastened: "Fastening holds",
    "not-fastened": "Fastening present",
    "fastening-unchanged": "Fastening state change",
    broken: "Unbroken fastening",
    sealed: "Sealed fastening",
    apart: "Fastened things together",
    "unknown-exit": "Exit from the current room",
    "not-at-entry": "Calling things back at the world's entry",
    "no-skill-test": "Declared test of skill",
    "unknown-skill-result": "Good, fair or poor try",
    "skill-not-yours": "A try takes nothing from another visitor",
    "no-matter": "A thing with a mass and a material",
    "not-damaged": "Damage to mend",
    "wrong-material": "Mending material of the thing's kind",
    "no-tool": "Mending tool",
    "no-know-how": "Know-how to mend",
    "not-empty": "Empty mending material",
    "too-much": "Carrying limit",
    "does-not-fit": "Container bearing limit",
    "cannot-bar": "Rigid barring thing",
    "nothing-to-bar": "Container or thing that opens",
    barred: "Barred container",
    claimed: "Unclaimed thing",
    "not-yours": "Claimer's allowance",
    "not-owner": "Claimer or game starter",
    "not-broken": "Broken thing to restore",
    "no-harm": "Bodies unharmed",
    "would-fall": "Warning before bringing parts down",
    "too-laden": "A heavy load on a climb or a tight way",
    "too-wide": "A way's width",
    "no-footing": "Firm ground for a cart",
    "too-heavy-for-way": "What a way bears",
    "out-of-reach": "A high way takes a leg up",
    unsteady: "A loose way takes someone steadying it",
    "cannot-help": "A helper's body can give the help",
    busy: "One lift at a time",
    "no-need": "Help a way needs",
    "not-asked": "An open ask to answer",
    "not-together": "Help to let go of",
    stays: "A character keeps to its place",
    "not-carried": "Carry what you pour or hold",
    "not-a-holder": "A holder to pour from",
    empty: "A holder with something in it",
    mixed: "One substance in a holder",
    "burned-away": "A thing not burned to ash",
    absent: "A photo or recording of the visitor's own that passed the checks",
    "not-media": "A photo, a recording or a film",
    unplayable: "A photo or recording to show or play",
    "no-player": "What it takes to play a recording",
  }),
);

// The longest request names only two objects. Leave room for long public handles.
const MAX_BODY = 8 * 1024;
export const ACTION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const ITEM_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
// Reserve room for multiple 8 KiB gateway decisions, JSON escaping and receipt metadata.
const MAX_COMPLETION = 1024 * 1024;
// A kept tool answer holds a whole observation (look, perceptions, speech), not one small action.
const MAX_ANSWER = 1024 * 1024;
async function body(request: Request, limit = MAX_BODY) {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const bytes = new Uint8Array(limit);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    if (length + value.length > limit) {
      await reader.cancel();
      return undefined;
    }
    bytes.set(value, length);
    length += value.length;
  }
}

const SENSES: readonly unknown[] = ["look", "touch", "smell", "listen"];

type Examination = {
  kind: "examine";
  objectId?: string;
  sense?: "look" | "touch" | "smell" | "listen";
};

/** An examination of a thing or person (`objectId`), or the place without one, by one sense. */
export function examination(value: unknown): Examination | undefined {
  if (!value || typeof value !== "object" || !("kind" in value) || value.kind !== "examine") return;
  const { objectId, sense } = value as Record<string, unknown>;
  if (Object.keys(value).some((key) => !["kind", "objectId", "sense"].includes(key))) return;
  if (objectId !== undefined && (typeof objectId !== "string" || !objectId)) return;
  if (sense !== undefined && !SENSES.includes(sense)) return;
  return {
    kind: "examine",
    ...(objectId === undefined ? {} : { objectId }),
    ...(sense === undefined ? {} : { sense: sense as Examination["sense"] & string }),
  };
}

/** The acts a test of skill can cover: a player's own plain act. */
const triable = new Set([
  "move",
  "pickup",
  "drop",
  "put",
  "use",
  "listen",
  "touch",
  "light",
  "extinguish",
]);
/** Each damage act's fields besides `kind`. */
const damageActs = {
  hit: ["toolId", "targetId"],
  mend: ["targetId", "materialId", "toolId"],
  bar: ["objectId", "targetId"],
  claim: ["objectId"],
  allow: ["objectId", "personId"],
  restore: ["objectId"],
} as const;

/** What a player agrees to on coming in: a list holding only `"harm"`, or undefined if invalid. */
export function agreement(value: unknown): readonly "harm"[] | undefined {
  if (!Array.isArray(value) || value.length > 1 || value.some((term) => term !== "harm")) return;
  return value as "harm"[];
}

/** One structured private-game action, or undefined. */
/** Whether `value[field]` is a nonempty string. */
function named<F extends string>(value: object, field: F): value is Record<F, string> {
  return (
    field in value &&
    typeof (value as Record<F, unknown>)[field] === "string" &&
    (value as Record<F, string>)[field] !== ""
  );
}

export function action(value: unknown): GameAction | undefined {
  if (!value || typeof value !== "object" || !("kind" in value)) return;
  const fields = Object.keys(value).length;
  const { kind } = value;
  switch (kind) {
    case "try": {
      // The player's app claims how a test of skill went; the game decides what that may cause.
      if (fields !== 3 || !("result" in value) || !("action" in value)) return;
      const { result } = value;
      if (result !== "good" && result !== "fair" && result !== "poor") return;
      const tried = action(value.action);
      if (!tried || !triable.has(tried.kind) || tried.kind === "try") return;
      return { kind, result, action: tried };
    }
    case "move":
      if (fields === 2 && "exit" in value && typeof value.exit === "string" && value.exit)
        return { kind, exit: value.exit };
      return;
    case "listen":
    case "touch":
      return fields === 1 ? { kind } : undefined;
    case "light":
    case "extinguish":
      if (fields === 2 && "target" in value)
        return { kind, target: decodeOpaqueId(value.target, "ObjectId") };
      return;
    case "refill":
      if (
        fields === 3 &&
        "target" in value &&
        "from" in value &&
        typeof value.from === "string" &&
        value.from
      )
        return { kind, target: decodeOpaqueId(value.target, "ObjectId"), from: value.from };
      return;
    case "pickup":
    case "drop":
    case "deposit":
    case "recall":
      if (fields === 2 && "objectId" in value)
        return { kind, objectId: decodeOpaqueId(value.objectId, "ObjectId") };
      return;
    case "put":
      if (fields === 3 && "objectId" in value && "containerId" in value)
        return {
          kind,
          objectId: decodeOpaqueId(value.objectId, "ObjectId"),
          containerId: decodeOpaqueId(value.containerId, "ObjectId"),
        };
      return;
    case "use":
      if (fields === 4 && "toolId" in value && "targetId" in value && "use" in value) {
        const { use } = value;
        if (use === "strike" || use === "pry" || use === "open" || use === "consume")
          return {
            kind,
            toolId: decodeOpaqueId(value.toolId, "ObjectId"),
            targetId: decodeOpaqueId(value.targetId, "ObjectId"),
            use,
          };
      }
      return;
    case "pour":
      if (fields === 2 && "objectId" in value)
        return { kind, objectId: decodeOpaqueId(value.objectId, "ObjectId") };
      if (fields === 3 && "objectId" in value && "into" in value)
        return {
          kind,
          objectId: decodeOpaqueId(value.objectId, "ObjectId"),
          into: decodeOpaqueId(value.into, "ObjectId"),
        };
      return;
    case "talk":
      if (
        (fields === 2 || fields === 3) &&
        "characterId" in value &&
        typeof value.characterId === "string" &&
        value.characterId
      ) {
        if (fields === 2) return { kind, characterId: value.characterId };
        if ("topic" in value && typeof value.topic === "string" && value.topic)
          return { kind, characterId: value.characterId, topic: value.topic };
      }
      return;
    case "shove":
    case "hush":
      if (fields === 2 && named(value, "characterId"))
        return { kind, characterId: value.characterId };
      return;
    case "say":
      // One spoken line, well under the request body limit.
      if (
        fields === 2 &&
        "text" in value &&
        typeof value.text === "string" &&
        value.text &&
        value.text.length <= 1000
      )
        return { kind, text: value.text };
      return;
    case "whisper":
      if (
        fields === 3 &&
        "personId" in value &&
        typeof value.personId === "string" &&
        value.personId &&
        "text" in value &&
        typeof value.text === "string" &&
        value.text &&
        value.text.length <= 1000
      )
        return { kind, personId: value.personId, text: value.text };
      return;
    case "give":
      if (
        fields === 3 &&
        "objectId" in value &&
        "characterId" in value &&
        typeof value.characterId === "string" &&
        value.characterId
      )
        return {
          kind,
          objectId: decodeOpaqueId(value.objectId, "ObjectId"),
          characterId: value.characterId,
        };
      return;
    case "wait":
    case "let-go":
      return fields === 1 ? { kind } : undefined;
    case "lift":
    case "hold":
      // Held to another thing, a lit light say, rather than by a person.
      if (kind === "hold" && fields === 3 && "objectId" in value && "targetId" in value)
        return {
          kind,
          objectId: decodeOpaqueId(value.objectId, "ObjectId"),
          targetId: decodeOpaqueId(value.targetId, "ObjectId"),
        };
      if (fields === 3 && "objectId" in value && named(value, "personId"))
        return {
          kind,
          objectId: decodeOpaqueId(value.objectId, "ObjectId"),
          personId: value.personId,
        };
      return;
    case "leg-up":
    case "steady":
      if (fields === 3 && named(value, "exit") && named(value, "personId"))
        return { kind, exit: value.exit, personId: value.personId };
      return;
    case "decline":
      if (fields === 2 && named(value, "personId")) return { kind, personId: value.personId };
      return;
    case "accept": {
      // A yes names the ask it agrees to: its help, and the thing or the way it is about.
      if (!named(value, "personId") || !named(value, "help")) return;
      // `give`: a yes to a gift another visitor offered.
      const help = value.help as HelpKind | "give";
      if (help !== "give" && !HELP_KINDS.includes(help)) return;
      const about = help === "lift" || help === "hold" || help === "give" ? "objectId" : "exit";
      if (fields === 3) return { kind, personId: value.personId, help };
      if (fields !== 4 || !named(value, about)) return;
      return about === "objectId"
        ? {
            kind,
            personId: value.personId,
            help,
            objectId: decodeOpaqueId(value.objectId, "ObjectId"),
          }
        : { kind, personId: value.personId, help, exit: value.exit };
    }
    // An exit here by its name, or a thing by its handle; a word is one short spoken line.
    case "unfasten":
    case "fasten": {
      if (!("target" in value) || typeof value.target !== "string" || !value.target) return;
      if (fields === 2) return { kind, target: value.target };
      if (
        fields === 3 &&
        "word" in value &&
        typeof value.word === "string" &&
        value.word &&
        value.word.length <= 64
      )
        return { kind, target: value.target, word: value.word };
      return;
    }
    case "force": {
      if (!("target" in value) || typeof value.target !== "string" || !value.target) return;
      if (fields === 2) return { kind, target: value.target };
      if (fields === 3 && "toolId" in value)
        return { kind, target: value.target, toolId: decodeOpaqueId(value.toolId, "ObjectId") };
      return;
    }
    case "brace":
      if (
        fields === 3 &&
        "objectId" in value &&
        "exit" in value &&
        typeof value.exit === "string" &&
        value.exit
      )
        return { kind, objectId: decodeOpaqueId(value.objectId, "ObjectId"), exit: value.exit };
      return;
    // Know-how by its pack id, to or from a person here by id; the game decides who knows what.
    case "teach":
    case "learn": {
      const person = kind === "teach" ? "to" : "from";
      const record = value as Record<string, unknown>;
      const knowHow = record.knowHow;
      const other = record[person];
      if (
        fields !== 3 ||
        typeof knowHow !== "string" ||
        !knowHow ||
        typeof other !== "string" ||
        !other
      )
        return;
      return kind === "teach" ? { kind, knowHow, to: other } : { kind, knowHow, from: other };
    }
    case "read":
      if (fields === 2 && "objectId" in value)
        return { kind, objectId: decodeOpaqueId(value.objectId, "ObjectId") };
      return;
    case "rest":
      return fields === 1 ? { kind } : undefined;
    // A held piece by its id; the game refuses one the player does not hold.
    case "show":
    case "pass":
      if (fields === 3 && named(value, "pieceId") && named(value, "personId"))
        return { kind, pieceId: value.pieceId, personId: value.personId };
      return;
    // A held piece by its id, or a photograph or recording someone brought, by its id in look.
    case "play":
      if (fields === 2 && named(value, "pieceId")) return { kind, pieceId: value.pieceId };
      if (fields === 2 && "objectId" in value)
        return { kind, objectId: decodeOpaqueId(value.objectId, "ObjectId") };
      return;
    // The caller names only their item: what passed the checks is read from the world's own record.
    case "bring":
      if (fields === 2 && named(value, "item") && ITEM_ID.test(value.item))
        return { kind, item: value.item };
      return;
    // Damage and its record: each field a non-empty string; a target or person may be a visitor.
    case "hit":
    case "mend":
    case "bar":
    case "claim":
    case "allow":
    case "restore": {
      const shape = damageActs[kind];
      const record = value as Record<string, unknown>;
      if (
        fields !== shape.length + 1 ||
        shape.some((key) => typeof record[key] !== "string" || !record[key])
      )
        return;
      return { kind, ...Object.fromEntries(shape.map((key) => [key, record[key]])) } as GameAction;
    }
    case "referee": {
      // A player never supplies the ruling; the runtime asks the referee for it.
      if (
        !("action" in value) ||
        fields !== 2 + Number("toolId" in value) + Number("targetId" in value)
      )
        return;
      const text = value.action;
      if (
        typeof text !== "string" ||
        text.length > 512 ||
        !text.trim() ||
        text.includes("\u0000") ||
        !text.isWellFormed()
      )
        return;
      return {
        kind,
        action: text,
        ...("toolId" in value && { toolId: decodeOpaqueId(value.toolId, "ObjectId") }),
        ...("targetId" in value && { targetId: decodeOpaqueId(value.targetId, "ObjectId") }),
      };
    }
    default:
      return;
  }
}

const MAX_WAIT_MS = 30_000;
const COUNT = /^(0|[1-9]\d*)$/u;

export function feedQuery(params: URLSearchParams) {
  const names = [...params.keys()];
  if (new Set(names).size !== names.length) return;
  if (names.some((name) => name !== "after" && name !== "waitMs")) return;
  const after = params.get("after") ?? "0";
  const waitMs = params.get("waitMs") ?? "0";
  if (!COUNT.test(after) || !COUNT.test(waitMs)) return;
  const query = { after: Number(after), waitMs: Number(waitMs) };
  if (!Number.isSafeInteger(query.after) || query.waitMs > MAX_WAIT_MS) return;
  return query;
}

/**
 * An expedition journals two refused actions: a fatal one's warning, answered `confirm`, and
 * an action that cancelled a pending warning. Replay meets the same refusal for each.
 */
function expectedRefusal(event: Extract<GameEvent, { kind: "action" }>["event"], code: string) {
  if (event.kind !== "expedition") return false;
  return event.warned === true ? code === "confirm" : event.command === "cancel";
}

/** What starting the game journaled: its start and what the starter then perceived, as a fire. */
function openingOf(journal: readonly GameEvent[]) {
  const end = journal.findIndex(({ kind }, index) => index > 0 && kind !== "perception");
  return end < 0 ? journal : journal.slice(0, end);
}

function replayPrefix(
  game: ReturnType<ReturnType<typeof createPrivateGameWorld>["start"]>,
  journal: readonly GameEvent[],
  turns?: Map<number, GameAnswer>,
) {
  // Replay inputs and choices. Each turn regenerates its hearings and awards for the new guest.
  for (const [index, entry] of journal.entries()) {
    switch (entry.kind) {
      case "hint-request":
        if ("refusal" in game.hint(entry.screen)) throw new Error("Inconsistent hint request");
        break;
      case "action": {
        // A cave's recorded character choices, made again on menus regenerated for the guest.
        const answer = game.act(journaledAction(entry), entry.decisions, !turns);
        turns?.set(index + 1, answer);
        const { refusal } = answer;
        if (refusal && !expectedRefusal(entry.event, refusal.code))
          throw new Error("Inconsistent game journal");
        break;
      }
      case "warned": {
        // The warning met again, so that the act repeated next goes ahead, as on resume.
        const answer = game.act(entry.action, undefined, !turns);
        turns?.set(index + 1, answer);
        if (answer.refusal?.code !== "would-fall") throw new Error("Inconsistent game journal");
        break;
      }
      case "undo":
        game.undo();
        break;
      case "start-over":
        game.startOver();
        break;
      case "withdrawn":
        withdrawn(game, entry);
        break;
    }
  }
}

/** Takes out what the journal records as deleted. */
function withdrawn(
  game: ReturnType<ReturnType<typeof createPrivateGameWorld>["start"]>,
  { objectId, by }: Extract<GameEvent, { kind: "withdrawn" }>,
) {
  if (!game.withdraw?.(objectId, by)) throw new Error("Inconsistent game journal");
}

/** Whether anyone ever brought a photo or recording into the game the journal records. */
const broughtInto = (journal: readonly GameEvent[]) =>
  journal.some((entry) => entry.kind === "action" && entry.event.kind === "brought");

/**
 * An answer with the words of each photo or recording it names, while the world keeps them, and the
 * author's asset only of the `kinds` its reader was granted.
 */
function withWords(
  body: string,
  words: (mediaId: string) => string | undefined,
  kinds: readonly MediaKind[],
): string {
  if (!body.includes('"mediaId"') && !body.includes('"assetId"')) return body;
  return JSON.stringify(
    JSON.parse(body, (_key, value: unknown) => {
      if (!value || typeof value !== "object" || !("medium" in value)) return value;
      if ("assetId" in value) {
        const { assetId: _assetId, ...rest } = value;
        const kind = MEDIUM_KINDS[value.medium as keyof typeof MEDIUM_KINDS];
        return kinds.includes(kind) ? value : rest;
      }
      if (!("mediaId" in value)) return value;
      const kept = words(String(value.mediaId));
      return kept === undefined ? value : { ...value, words: perceivedWords(kept) };
    }),
  );
}

async function viewerId({ issuer, subject }: IssuedToken) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify({ issuer, subject })),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const fingerprint = (text: string) => sha256Hex(new TextEncoder().encode(text));

/** A keyed action's stored identity: a digest of its request, so no text a guest sent is kept. */
const actionDigest = fingerprint;

// A takeover needs the original envelope (including its command id and revision). The
// request digest has already matched before we put the retrying player's words back.
function attemptEnvelope(bytes: string, retry?: string) {
  if (!bytes.includes("visitor.referee")) return bytes;
  const envelope = JSON.parse(bytes);
  const command = decodeCanonicalNode(envelope.command) as {
    type: string;
    payload: { action: string | null };
  };
  if (command.type !== "visitor.referee") return bytes;
  const args = retry === undefined ? undefined : JSON.parse(retry);
  const action = args?.text ?? args?.words ?? args?.action?.text ?? null;
  if (retry !== undefined && typeof action !== "string") return "";
  return JSON.stringify({
    ...envelope,
    command: encodeCanonicalNode({ ...command, payload: { ...command.payload, action } }),
  });
}

function listPage(params: URLSearchParams) {
  const cursors = params.getAll("cursor");
  if (cursors.length > 1 || params.has("after")) return;
  params.delete("cursor");
  const size = page(params);
  if (!size) return;
  if (cursors.length === 0) return { limit: size.limit };
  const match = /^(0|[1-9]\d*)\.([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/u.exec(cursors[0]!);
  if (!match || !Number.isSafeInteger(Number(match[1]))) return;
  return { limit: size.limit, cursor: { time: Number(match[1]), id: match[2]! } };
}

function denied() {
  return json({ error: "authorization_refused" }, 403);
}

// Every failed join with an invitation answers alike, so a refusal says nothing about the game.
const refusedInvitation = () =>
  json({ error: "invitation-refused", reason: "This invitation can't be used." }, 403);

// Every pass that can't be used answers alike, whatever became of it, its game or its visitor.
const refusedPass = () => json({ error: "pass-refused", reason: "This pass can't be used." }, 403);

const refused = ({ code, reason }: { code: string; reason: string }, status: number) =>
  json({ error: code, reason }, status);

/**
 * The guest id of the visitor whose handle look's people show as `personId` (`visitor-person-N`,
 * by join order counting those who left), or undefined.
 */
export function visitorAt(journal: readonly GameEvent[], personId: string) {
  const ordinal = /^visitor-person-([1-9]\d*)$/u.exec(personId)?.[1];
  if (ordinal === undefined || !Number.isSafeInteger(Number(ordinal))) return undefined;
  const entries = journal.filter((entry) => entry.kind === "started" || entry.kind === "joined");
  const entry = entries[Number(ordinal) - 1];
  return entry && "guestId" in entry ? entry.guestId : undefined;
}

/** Whether the guest `guestId` started or joined the game the journal records. */
const visited = (journal: readonly GameEvent[], guestId: string) =>
  journal.some(
    (entry) => (entry.kind === "started" || entry.kind === "joined") && entry.guestId === guestId,
  );

/** The status of each refusal to leave or remove. */
const departureStatus: Partial<Record<string, number>> = {
  "not-starter": 403,
  "unknown-visitor": 404,
};

/** Whether anyone has joined the game the journal records. */
const sharedJournal = (journal: readonly GameEvent[]) =>
  journal.some((entry) => entry.kind === "joined");

function explain(refusal: NonNullable<GameAnswer["refusal"]>, inspect: boolean) {
  const { code, reason } = refusal;
  return inspect ? { code, reason, rule: rules.get(code) } : playerRefusal(refusal);
}

/** Decides a referee menu. Without one, a referee action is refused `referee-off`. */
export type RefereePort = (menu: RefereeMenu) => Promise<RefereeRuling>;

/**
 * Asks a model for a character's words. Without one, a character answers the pack's
 * `unavailable` line; a refusal or a rejection does too, and play goes on.
 */
export type TalkPort = (request: CharacterTalkRequest) => Promise<CharacterAnswer>;

/** Decides whether an authored hint reveals something unseen; `undefined` leaves it to the name screen. */
export type HintPort = (screen: HintScreen) => Promise<boolean | undefined>;

function jsonLeaves(text: string): string[] {
  try {
    return stringLeaves(JSON.parse(text));
  } catch {
    return [text];
  }
}

/** Every text a player sent: body strings, the call note's strings and query values but the action ID. */
/** Every text a visitor sent: the body's JSON strings, the call note's and each query value but the action ID. */
export function sentTexts(
  request: Request,
  text: string | undefined | null,
  params: URLSearchParams,
) {
  const texts = text ? jsonLeaves(text) : [];
  const header = request.headers.get("Clockgrove-Call");
  if (header !== null) {
    let decoded: string | undefined;
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(base64url.decode(header));
    } catch {
      decoded = undefined;
    }
    texts.push(...(decoded === undefined ? [header] : jsonLeaves(decoded)));
  }
  for (const [key, value] of params) if (key !== "actionId") texts.push(value);
  return texts;
}

const json = jsonAnswer;

/** The free text an action carries: words said, whispered or raised, or a referee action. */
function spokenTexts(input: GameAction): string[] {
  switch (input.kind) {
    case "say":
    case "whisper":
      return [input.text];
    case "talk":
      return input.topic === undefined ? [] : [input.topic];
    case "referee":
      return [input.action];
    default:
      return [];
  }
}

/** A private game's space for the personal-details judge: invited, its pack's names its story. */
export function privateGamePersonalDetailsWorld(
  definition: PrivateGameDefinition,
): PersonalDetailsSpace {
  const { entities, spaces } = definition.policy;
  return {
    names: entities.map(({ name }) => name),
    places: spaces.map(({ name }) => name),
    open: false,
    branch: false,
  };
}

type Session = ReturnType<ReturnType<typeof createPrivateGameWorld>["resume"]>;

/** How many games keep their latest session in memory (decision: each holds its world's rows). */
const PLAYED_GAMES = 8;
/** What only looks at a game: its answer is the session's, whoever resumed it. */
const LOOKS: ReadonlySet<string> = new Set(["answer", "look", "resume", "score"]);

export function openPrivateGames(options: {
  registerPlay?: (worldId: string) => Promise<void>;
  /** The living world alone knows whether the verified guest still belongs. */
  playerStay?: (
    guest: Pick<IssuedToken, "issuer" | "subject">,
    scope: { tenantId: string; worldId: string; timelineId: string; spaceId: string | undefined },
  ) => Promise<
    { stay: string; markPlayed(): Promise<boolean>; record(): Promise<unknown> } | undefined
  >;
  scope: { tenantId: string; worldId: string; timelineId: string };
  spaces: readonly string[];
  definition: PrivateGameDefinition & {
    readonly policy: {
      readonly narrator?: Narrator;
      readonly sharedGuests?: boolean;
      readonly privateGuests?: boolean;
    };
  };
  worldId: string;
  telemetry: EngineEnvironment;
  store: GameStore;
  /** The issuer of guest tokens, signed with the store's key. */
  guest: { issuer: string; audience: string };
  issuers: readonly TrustedIssuerSetting[];
  keys: Readonly<Record<string, string>>;
  environment: string;
  /**
   * Test journeys only: awaited at each step of a keyed shared action (after a claim is granted,
   * after its bytes are kept, before the holder's check before observing, before its answer is
   * kept, before a repeat waits), so a journey can
   * hold one call there and force another to overlap it.
   */
  onGuestAction?: (step: "claim" | "bytes" | "check" | "answer" | "wait", key: string) => unknown;
  /**
   * The personal-details door for text others in the game will hear (issue 1939); absent, nothing
   * is judged. Used as given: its `world` answers the game's space as invited (`open: false`) with
   * the definition's names, as `privateGamePersonalDetailsWorld` gives them.
   */
  personalDetails?: PersonalDetailsPort<{ readonly principalId: string }>;
  /** The local database and command slot become available after this game host opens. */
  worldMedia?: () => WorldMedia | undefined;
  /** Upload consent and intake are independent of turn generation. */
  playerMedia?: PrivateGameMedia | undefined;
}) {
  const pending = new Set<Promise<unknown>>();
  let authored: ReadonlySet<string> | undefined;
  const authoredValues = () => {
    authored ??= authoredSensitiveValues(options.definition);
    return authored;
  };
  // Acts in flight by game and action ID, each settling once the store recorded or refused it,
  // so a retried action never pays twice and a reader of its stored answer waits for it.
  const acting = new Map<string, Promise<void>>();
  // Hint decisions in flight by game; a later hint request on the game waits for its turn.
  const hinting = new Map<string, Promise<void>>();
  const host: EngineHost = {
    environment: options.telemetry,
    retain(work) {
      pending.add(work);
      void work.finally(() => pending.delete(work));
    },
  };
  const { store } = options;
  /**
   * The session each game's latest look or act left, the least recently used first: a look at a game
   * nothing has changed since is answered from it, and an act moves its live rows on by what the act
   * changed. Only memory: a session counts while the stored journal is the one it stands at, and any
   * other is resumed from the journal.
   */
  const played = new Map<string, { readonly journal: string; readonly session: Session }>();
  function keepSession(id: string, journal: readonly GameEvent[], session: Session) {
    played.delete(id);
    played.set(id, { journal: JSON.stringify(journal), session });
    if (played.size > PLAYED_GAMES) played.delete(played.keys().next().value!);
  }
  /** Game `id` as `journal` leaves it, to look at and never to act on. */
  function lookedAt(id: string, journal: readonly GameEvent[]): Session {
    const kept = played.get(id);
    const session =
      kept?.journal === JSON.stringify(journal) ? kept.session : resumed(id, anyIssuer, journal);
    keepSession(id, journal, session);
    return session;
  }
  /** Game `id` resumed from `journal` in `world`, on the rows its last session here left. */
  function resumed(
    id: string,
    issuer: GameIssuer,
    journal: readonly GameEvent[],
    world = createPrivateGameWorld(options.definition, issuer),
  ): Session {
    return world.resume(issuer, journal, played.get(id)?.session.gameRows());
  }
  function gamePaintingPrivacy({ look, people, guestId }: ReturnType<typeof decodeAnswer>) {
    const personas = people
      .filter((p) => p.kind === "visitor" && p.id !== guestId)
      .map((p) => p.id);
    const visible = new Set(
      look.ok ? look.entities.flatMap((e) => (e.container ? [e.id, e.container.id] : [e.id])) : [],
    );
    const things = [...visible].filter((id) => id.startsWith("brought."));
    const policy = options.definition.policy;
    const found = policy.entities.some(
      (item) => (item.discoverBy || item.group) && visible.has(visitorHandle(policy, item)),
    );
    return {
      persona: guestId,
      personas,
      things,
      personal: found || !!personas.length || !!things.length,
    };
  }
  const { narrator } = options.definition.policy;
  const rulesOfPlay = options.definition.policy.game;
  // An expedition is for one visitor whatever the pack says.
  const maximum = rulesOfPlay?.expedition ? 1 : (rulesOfPlay?.visitors?.maximum ?? 1);
  const anyone = () => ({ gameId: crypto.randomUUID(), guestId: crypto.randomUUID() });
  /** The issuer of sessions that only resume a stored game, which takes its ids from its journal. */
  const anyIssuer = { issue: anyone };
  /** Why nobody more could join the game `journal` records now: the simulator's own refusal. */
  /** Each invitation refusal's plain reason, as the simulator gives it, for when it gives none. */
  const invitationRefusals = {
    "single-visitor": "This game is for one visitor.",
    "game-full": "This game has no room for another visitor.",
    "game-finished": "This game is over.",
  } as const;
  function seatRefusal(journal: readonly GameEvent[] | undefined) {
    if (!journal) return undefined;
    const probe = { issue: anyone };
    const world = createPrivateGameWorld(options.definition, probe);
    // Seats alone: whether the probe agreed to harm says nothing about the game.
    const joined = world.join(probe, world.resume(probe, journal), { agree: ["harm"] });
    return joined.ok ? undefined : joined.refusal;
  }
  /**
   * A shared game replayed turn by turn, as `replayPrefix` does for one visitor: `viewer`'s own
   * session and the answer to each of their actions, by its position in their own history.
   */
  function sharedReplay(
    journal: readonly GameEvent[],
    viewer: string,
    opening?: (answer: GameAnswer) => void,
  ) {
    let guestId = viewer;
    const replayer = { issue: () => ({ gameId: crypto.randomUUID(), guestId }) };
    const world = createPrivateGameWorld(options.definition, replayer);
    const game = world.resume(replayer, openingOf(journal));
    const starter = journal[0]?.kind === "started" ? journal[0].guestId : viewer;
    const as = (by: string | undefined) => game.visitor(by ?? starter) ?? game;
    if (starter === viewer) opening?.(game.read());
    const answers: GameAnswer[] = [];
    for (const entry of journal.slice(1)) {
      switch (entry.kind) {
        case "joined": {
          guestId = entry.guestId;
          const named = {
            ...(entry.name !== undefined && { name: entry.name }),
            ...(entry.agreed && { agree: entry.agreed }),
          };
          const joined = world.join(replayer, game, named);
          if (!joined.ok) throw new Error("Inconsistent game journal");
          if (guestId === viewer) opening?.(joined.session.read());
          break;
        }
        case "hint-request":
          if ("refusal" in as(entry.by).hint(entry.screen))
            throw new Error("Inconsistent hint request");
          break;
        case "action":
        case "warned": {
          // A warning is met again, so that the act repeated next goes ahead, as on resume.
          const answer =
            entry.kind === "action"
              ? as(entry.by).act(journaledAction(entry), entry.decisions)
              : as(entry.by).act(entry.action);
          if ((entry.by ?? starter) === viewer) answers.push(answer);
          break;
        }
        case "left":
          if (entry.by === undefined) as(entry.guestId).leave();
          else as(entry.by).remove(entry.guestId);
          break;
        case "undo":
          game.undo();
          break;
        case "start-over":
          game.startOver();
          break;
        case "withdrawn":
          withdrawn(game, entry);
          break;
      }
    }
    const mine = as(viewer);
    const turns = new Map<number, GameAnswer>();
    for (const [index, { entry }] of mine.history().entries())
      if (entry.kind === "action" || entry.kind === "warned")
        turns.set(index + 1, answers[turns.size]!);
    return { game: mine, turns };
  }
  function paintingHistory(journal: readonly GameEvent[], viewer: string, answer: object) {
    const current = decodeAnswer(JSON.parse(JSON.stringify(answer)));
    if (!current.turn) return {};
    const history = new AnswerHistory();
    let before: ReturnType<typeof decodeAnswer> | undefined;
    function remember(prior: GameAnswer) {
      if (prior.turn >= current.turn || prior.guestId !== viewer || prior.gameId !== current.gameId)
        return;
      before = decodeAnswer(JSON.parse(JSON.stringify(playerAnswer(prior, narrator))));
      history.add(before);
    }
    const { turns } = sharedReplay(journal, viewer, remember);
    for (const prior of turns.values()) remember(prior);
    const seen = history.add(current);
    return { ...(before && { before }), ...(seen && { seen }) };
  }
  /** Replay the same recorded choices as a recap. Only this visitor's turns can become panels. */
  function privatePanels(journal: readonly GameEvent[], viewer: string, answer: object) {
    let turns: Map<number, GameAnswer>;
    if (sharedJournal(journal)) turns = sharedReplay(journal, viewer).turns;
    else {
      const issuer = { issue: () => ({ gameId: crypto.randomUUID(), guestId: viewer }) };
      turns = new Map();
      const game = createPrivateGameWorld(options.definition, issuer).resume(
        issuer,
        openingOf(journal),
      );
      replayPrefix(game, journal, turns);
    }
    // Walk back from the actual reply, skipping replaced turns after an undo or restart.
    // The factory accepts up to six panels in strictly increasing turn order.
    const panels: object[] = [answer];
    let before = Number("turn" in answer ? answer.turn : 0);
    for (const prior of [...turns.values()].reverse()) {
      if (prior.turn >= before) continue;
      panels.unshift(playerAnswer(prior, narrator));
      before = prior.turn;
      if (panels.length === 6) break;
    }
    return panels;
  }
  const waiters = new Map<string, Set<() => void>>();
  let closing = false;
  function notify(gameId: string) {
    const wakes = waiters.get(gameId);
    waiters.delete(gameId);
    for (const wake of wakes ?? []) wake();
  }
  function nextPerception(gameId: string, ms: number) {
    return new Promise<void>((resolve) => {
      const wakes = waiters.get(gameId) ?? new Set();
      waiters.set(gameId, wakes);
      const wake = () => {
        clearTimeout(timer);
        wakes.delete(wake);
        if (!wakes.size && waiters.get(gameId) === wakes) waiters.delete(gameId);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      wakes.add(wake);
    });
  }
  const guest = { kind: "shared-key", ...options.guest } as const;
  // The guest issuer's name is reserved: a configured issuer of that name is not trusted here.
  const issuers = [...options.issuers.filter(({ issuer }) => issuer !== guest.issuer), guest];
  const keys = { ...options.keys, [guest.issuer]: store.key };
  // A local guest can resume over a long campaign without a refresh service.
  // `world` names the private world the token plays in; what its guest may do there is the world's
  // own record, so the claim grants nothing.
  const mintGuest = (subject: string = crypto.randomUUID(), world?: GuestWorld) =>
    new SignJWT(world ? { world } : {})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(guest.issuer)
      .setAudience(guest.audience)
      .setSubject(subject)
      // One visitor can hold several tokens (issue 2087): each is its own, even two in one second.
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime("365d")
      .sign(base64url.decode(store.key));
  // A play's answer carries this pass, so how long its file opens is in the pass and nothing is kept.
  const PLAY_PASS = { typ: "media-play+jwt", audience: "clockgrove-media-play" } as const;
  const playPass = (gameId: string, viewer: string, thing: string) => {
    const at = Math.floor(now() / 1000);
    return new SignJWT({ game: gameId, thing })
      .setProtectedHeader({ alg: "HS256", typ: PLAY_PASS.typ })
      .setAudience(PLAY_PASS.audience)
      .setSubject(viewer)
      .setIssuedAt(at)
      .setExpirationTime(at + OPEN_WITHIN_S)
      .sign(base64url.decode(store.key));
  };
  const freshPlay = async (pass: string, gameId: string, viewer: string, thing: string) => {
    try {
      const { payload } = await jwtVerify(pass, base64url.decode(store.key), {
        ...PLAY_PASS,
        algorithms: ["HS256"],
        subject: viewer,
        requiredClaims: ["exp"],
        currentDate: new Date(now()),
      });
      return payload.game === gameId && payload.thing === thing;
    } catch {
      return false;
    }
  };
  // The shared space as the runtime routes it: the world's first space, where visitors enter.
  const guestScope = () => {
    const { tenantId, worldId, timelineId } = options.scope;
    return { tenantId, worldId, timelineId, spaceId: options.spaces[0] };
  };

  type GuestWorld = Record<"worldId" | "timelineId" | "spaceId", string>;
  const guestWorld = (value: unknown): GuestWorld | undefined => {
    if (typeof value !== "object" || value === null) return undefined;
    const { worldId, timelineId, spaceId } = value as Record<string, unknown>;
    const ids = [worldId, timelineId, spaceId];
    return ids.every((id) => typeof id === "string" && id !== "" && id.length <= 256)
      ? ({ worldId, timelineId, spaceId } as GuestWorld)
      : undefined;
  };

  /** The world a guest's verified token plays in: the private one it names, or the town. */
  const tokenScope = ({ claims }: Pick<IssuedToken, "claims">) => ({
    ...guestScope(),
    ...guestWorld(claims.world),
  });

  // Same UTF-8 input as clockgrove.media_world_digest.
  const playDigest = (worldId: string) => fingerprint(guestScope().tenantId + "\0" + worldId);

  const { sharedGuests, privateGuests = sharedGuests } = options.definition.policy;
  const currentStay = (token: IssuedToken) => options.playerStay?.(token, tokenScope(token));
  function passGuest(holder: { subject: string; id: string | null }) {
    if (holder.id !== null) return { subject: holder.subject, world: undefined, stay: undefined };
    try {
      const scoped = JSON.parse(holder.subject) as {
        subject: unknown;
        world: unknown;
        stay: unknown;
      };
      const world = guestWorld(scoped.world);
      if (
        typeof scoped.subject === "string" &&
        typeof scoped.stay === "string" &&
        (scoped.world === undefined || world)
      )
        return { subject: scoped.subject, world, stay: scoped.stay };
    } catch {
      return undefined;
    }
    return undefined;
  }

  const admits = (world?: GuestWorld) =>
    world && world.worldId !== options.scope.worldId ? privateGuests : sharedGuests;
  const notShared = () =>
    json(
      {
        error: "guests-not-shared",
        reason: "This world does not let guests join its shared space.",
      },
      403,
    );

  /** The request's JSON object, or its refusal. `{}` when the body is empty. */
  async function fieldsOf(request: Request): Promise<Record<string, unknown> | Response> {
    try {
      const text = await body(request);
      if (text === undefined) return json({ error: "request-too-large" }, 413);
      const value: unknown = JSON.parse(text || "{}");
      if (value && typeof value === "object" && !Array.isArray(value))
        return value as Record<string, unknown>;
    } catch {}
    return json({ error: "invalid-body" }, 400);
  }

  /**
   * `POST /v1/private-games/passes`: a few words that carry the guest who asks into another app as
   * the same visitor, in the game `gameId` names or else the shared space. Only this answer holds
   * them.
   */
  async function issuePass(request: Request, verifier: TrustedIssuers): Promise<Response> {
    if (request.method !== "POST") return json({ error: "method-not-allowed" }, 405);
    const credential = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
    const verified = credential && (await verifier.verifyToken(credential).catch(() => undefined));
    if (!verified || verified.callerKind === "service")
      return json({ error: "invalid-token" }, 401);
    if (verified.issuer !== guest.issuer)
      return refused(
        { code: "not-a-guest", reason: "Only a guest needs a pass. Sign in to the other app." },
        403,
      );
    const fields = await fieldsOf(request);
    if (fields instanceof Response) return fields;
    const { gameId = null, ...rest } = fields;
    if (Object.keys(rest).length || (gameId !== null && typeof gameId !== "string"))
      return json({ error: "invalid-body" }, 400);
    const world = gameId === null ? guestWorld(verified.claims.world) : undefined;
    if (gameId === null && !admits(world)) return notShared();
    const { subject, expiresAt } = verified;
    // For living play the pass subject is the guest in the world of the verified
    // token. Keep that identity together for the lifetime of the one-use pass.
    const member = gameId === null ? await currentStay(verified) : undefined;
    if (gameId === null && !member) return refusedPass();
    const passSubject = member ? JSON.stringify({ subject, world, stay: member.stay }) : subject;
    if (member && world && world.worldId !== options.scope.worldId && !(await member.markPlayed()))
      return refusedPass();
    if (member && world) await options.registerPlay?.(world.worldId);
    const issued = await store.issuePass(
      {
        viewer: await viewerId(verified),
        subject: passSubject,
        id: gameId,
      },
      { credential, expiresAt },
    );
    if (!issued)
      return gameId === null
        ? json({ error: "invalid-token" }, 401)
        : refused(
            { code: "unknown-game", reason: "You are not playing a game with that id." },
            404,
          );
    return json({ ...issued, expiresAt: new Date(issued.expiresAt).toISOString() });
  }

  /**
   * `POST /v1/private-games/carry-on`: a pass's words, in place of a credential, answer what joining
   * answers there, for the visitor who asked for the pass, with a new token. `endOld` ends the
   * token they asked with.
   */
  async function carryOn(request: Request, verifier: TrustedIssuers): Promise<Response> {
    if (request.method !== "POST") return json({ error: "method-not-allowed" }, 405);
    if (request.headers.has("authorization"))
      return json({ error: "carry-on-takes-no-credential" }, 400);
    const sensitive = await screenSensitiveText(
      sentTexts(request, undefined, new URL(request.url).searchParams),
      authoredValues,
    );
    if (sensitive) return json(sensitiveTextRefusal(sensitive), SENSITIVE_TEXT_STATUS);
    let note: ReturnType<typeof callNote>;
    try {
      note = callNote(request.headers.get("Clockgrove-Call"), "carry-on", MAX_BODY);
    } catch {}
    if (!note) return json({ error: "invalid-call" }, 400);
    const call = note;
    const fields = await fieldsOf(request);
    if (fields instanceof Response) return fields;
    const { pass, endOld = false, ...rest } = fields;
    if (Object.keys(rest).length || typeof pass !== "string" || typeof endOld !== "boolean")
      return json({ error: "invalid-body" }, 400);
    const holder = await store.passHolder(pass);
    if (!holder) return refusedPass();
    const visitor = passGuest(holder);
    if (!visitor) return refusedPass();
    const { world } = visitor;
    if (holder.id === null && !admits(world)) return notShared();
    const token = await mintGuest(visitor.subject, world);
    const carried = await verifier.verifyToken(token);
    if ((await viewerId(carried)) !== holder.viewer) return refusedPass();
    const { issuer, subject } = carried;
    const member = holder.id === null ? await currentStay(carried) : undefined;
    if (holder.id === null && (!member || member.stay !== visitor.stay)) return refusedPass();
    const answered = await store.usePass(pass, endOld, (saved) => {
      const done = callRecord(call, "carried-on");
      if (!saved)
        return {
          response: json({ token, scope: tokenScope(carried), narrator: narrator ?? null }),
          call: done,
        };
      const port = { issue: () => ({ gameId: crypto.randomUUID(), guestId: holder.viewer }) };
      const game = createPrivateGameWorld(options.definition, port).resume(port, saved.journal);
      const { opening } = options.definition.policy;
      const goal = statedGoal(rulesOfPlay);
      return {
        response: json({
          ...(opening && { opening }),
          ...(goal && { goal }),
          answer: playerAnswer((game.visitor(holder.viewer) ?? game).read(), narrator),
          identity: { issuer, subject },
          token,
          ...(saved.assists && { assists: true }),
        }),
        call: done,
      };
    });
    if (!answered) return refusedPass();
    if (member) {
      if (world && world.worldId !== options.scope.worldId && !(await member.markPlayed()))
        return refusedPass();
      await member.record();
      answered.endAfterReceipt?.();
    }
    return answered.response;
  }

  /**
   * `/v1/private-games/guest`: a guest identity for the world's shared space, when it lets guests in.
   * A `POST` with a guest's own token and a private `world` answers a token of theirs for that world.
   */
  async function sharedGuest(request: Request, verifier: TrustedIssuers): Promise<Response> {
    if (request.method !== "POST" && request.method !== "GET")
      return json({ error: "method-not-allowed" }, 405);
    if (!sharedGuests && !privateGuests) return notShared();
    const auth = request.headers.get("authorization");
    const minting = request.method === "POST";
    if (minting && auth === null)
      return json(
        { token: await mintGuest(), scope: guestScope(), narrator: narrator ?? null },
        201,
      );
    const bearer = /^Bearer (\S+)$/iu.exec(auth ?? "")?.[1];
    const verified = bearer && (await verifier.verifyToken(bearer).catch(() => undefined));
    if (!verified || verified.callerKind === "service" || verified.issuer !== guest.issuer)
      return json({ error: "invalid-token" }, 401);
    const { issuer, subject, audience, issuedAt, expiresAt } = verified;
    if (minting) {
      const fields = await fieldsOf(request);
      if (fields instanceof Response) return fields;
      const world = guestWorld(fields.world);
      if (world === undefined) return json({ error: "invalid-body" }, 400);
      return json({ token: await mintGuest(subject, world) }, 201);
    }
    return json({
      issuer,
      subject,
      audience,
      issuedAt,
      expiresAt,
      scope: tokenScope(verified),
      town: guestScope(),
      narrator: narrator ?? null,
    });
  }

  /**
   * `/internal/program-guests`, for the MCP adapter alone: a token of the guest a trusted program
   * calls `name`. The guest is worked out from the program and the name, so it is the same one each
   * time, no other program reaches it, and nothing is kept.
   */
  async function programGuest(request: Request, verifier: TrustedIssuers): Promise<Response> {
    if (request.method !== "POST") return json({ error: "method-not-allowed" }, 405);
    if (!sharedGuests && !privateGuests) return notShared();
    const bearer = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
    const caller = bearer && (await verifier.verifyToken(bearer).catch(() => undefined));
    if (!caller || caller.callerKind === "service" || caller.issuer === guest.issuer)
      return json(
        { error: "untrusted-host", reason: "This world does not trust the caller." },
        401,
      );
    const fields = await fieldsOf(request);
    if (fields instanceof Response) return fields;
    const { name } = fields;
    if (typeof name !== "string" || name === "") return json({ error: "invalid-body" }, 400);
    const subject = `program:${fingerprint(JSON.stringify([await viewerId(caller), name]))}`;
    return json({ token: await mintGuest(subject) }, 201);
  }
  type InspectOwner = (
    identity: VerifiedExternalIdentity,
    token: IssuedToken,
  ) => Promise<
    { principalId: string; conversation: boolean; privateCognition: boolean } | undefined
  >;

  async function ledger(
    request: Request,
    verifier: TrustedIssuers,
    ownerPrincipal: (token: IssuedToken) => string | undefined,
  ): Promise<Response> {
    const credential = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
    const verified = credential && (await verifier.verifyToken(credential).catch(() => undefined));
    if (verified && verified.callerKind !== "service") {
      const viewer = await viewerId(verified);
      if (verified.issuer === guest.issuer || (!ownerPrincipal(verified) && store.plays(viewer))) {
        store.audit(viewer, null, new URL(request.url).pathname, "deny");
        return denied();
      }
    }
    // The ordinary runtime still authenticates and authorizes every other caller.
    return new Response(null, { status: 204 });
  }

  async function inspector(
    verifier: TrustedIssuers,
    inspectOwner: InspectOwner | undefined,
    credential: string,
    player: IssuedToken,
  ) {
    const linked = await verifier.authenticate(credential).catch(() => undefined);
    if (linked && linked.callerKind !== "service") return inspectOwner?.(linked, player);
    return undefined;
  }

  async function inspectRun(
    request: Request,
    verifier: TrustedIssuers,
    inspectOwner: InspectOwner | undefined,
  ): Promise<Response> {
    // Leave shared run IDs and other selectors to the runtime inspector.
    const value: unknown = await body(request)
      .then((text) => text && JSON.parse(text))
      .catch(() => undefined);
    if (
      !value ||
      typeof value !== "object" ||
      !("runId" in value) ||
      typeof value.runId !== "string" ||
      !value.runId.startsWith("private:")
    )
      return new Response(null, { status: 204 });
    if (!inspectOwner) return json({ error: "owner-route-not-hosted" }, 501);
    return withRequestTrace(
      request,
      async () => {
        let input: RunInspectRequest | undefined;
        try {
          input = decodeRunInspectRequest(value);
        } catch {
          input = undefined;
        }
        const bearer = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
        const token = bearer && (await verifier.verifyToken(bearer).catch(() => undefined));
        const actor = token ? await viewerId(token) : "anonymous";
        const entry = input && "runId" in input.entry && promptEntry(input.entry.runId);
        if (!input || !entry) {
          store.audit(actor, null, "prompt", "deny");
          return json({ error: "invalid_inspection_request" }, 400);
        }
        const { tenantId, worldId, timelineId, spaceId } = input.scope;
        const ceiling =
          tenantId === options.scope.tenantId &&
          worldId === options.scope.worldId &&
          timelineId === options.scope.timelineId &&
          options.spaces.includes(spaceId) &&
          bearer &&
          token &&
          token.callerKind !== "service"
            ? await inspector(verifier, inspectOwner, bearer, token)
            : undefined;
        const run = store.prompt(entry, actor, ceiling);
        if (!ceiling) return denied();
        return run
          ? json({ entry: input.entry, runs: [run] } satisfies RunWalk)
          : json({ error: "run_not_found" }, 404);
      },
      host,
    );
  }

  /** Takes a brought thing out of saved game `gameId`; `stored` follows the transaction that did. */
  function takingOut(gameId: string, viewer: string) {
    const issuer = { issue: () => ({ gameId: crypto.randomUUID(), guestId: viewer }) };
    // The session a stored deletion left, and the journal it stands at.
    let left: { journal: readonly GameEvent[]; session: Session } | undefined;
    return {
      withdraw(journal: GameEvent[], thing: string, by: "bringer" | "owner") {
        const game = resumed(gameId, issuer, journal);
        if (!game.withdraw?.(thing, by)) return undefined;
        const after = game.snapshot().journal;
        left = { journal: after, session: game };
        return { turns: game.standing().turns, journal: after, rows: game.gameRows() };
      },
      stored() {
        if (!left) return;
        keepSession(gameId, left.journal, left.session);
        notify(gameId);
      },
    };
  }

  /** As in the shared world: the pack grants its guests media, a member's token its bearer. */
  const grantedMedia = async (verifier: TrustedIssuers, credential: string, issuer: string) =>
    issuer === guest.issuer
      ? options.definition.policy.guestMedia
      : (await verifier.facts(credential)).media;

  /** The media kinds the world allows that the request's bearer was granted; none without one. */
  async function mediaKinds(
    request: Request,
    verifier: TrustedIssuers,
  ): Promise<readonly MediaKind[]> {
    const { allowedMedia = [], entities } = options.definition.policy;
    if (!allowedMedia.length || !entities.some(({ media }) => media?.assetId)) return [];
    const credential = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
    if (!credential) return [];
    try {
      const { issuer } = await verifier.verifyToken(credential);
      const granted = await grantedMedia(verifier, credential, issuer);
      return allowedMedia.filter((kind) => granted?.includes(kind));
    } catch {
      // No grant can be read: the words alone.
      return [];
    }
  }

  /** Media routes for one game, for its players and, to delete, the world's owner. */
  async function mediaRoute(
    request: Request,
    verifier: TrustedIssuers,
    inspectOwner: InspectOwner | undefined,
    { gameId, route }: NonNullable<ReturnType<typeof gameMediaRoute>>,
  ): Promise<Response> {
    if (request.method !== "POST") return json({ error: "method-not-allowed" }, 405);
    const credential = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
    const player = credential && (await verifier.verifyToken(credential).catch(() => undefined));
    if (!player || player.callerKind === "service") return json({ error: "invalid-token" }, 401);
    const viewer = await viewerId(player);
    let value: unknown;
    // A sent file is the body, and is left unread: what it is comes in the address.
    if (route === "send") value = sendFields(request.url);
    else
      try {
        value = JSON.parse((await body(request, MAX_COMPLETION)) ?? "");
      } catch {}
    if (!value || typeof value !== "object" || Array.isArray(value))
      return json({ error: "invalid-body" }, 400);
    // A deployed world hosts no owner inspection: there the verified token itself names its owner.
    const owner =
      route === "erase" &&
      player.issuer !== guest.issuer &&
      (inspectOwner
        ? (await inspector(verifier, inspectOwner, credential, player)) !== undefined
        : (await verifier.facts(credential)).role === "owner");
    // Whoever left the game may still delete what they brought; anything else is for its players.
    const member = store.membership(gameId, viewer) !== undefined;
    if (!member && route !== "erase") return json({ error: "unknown-game" }, 404);
    const uploads = options.playerMedia;
    if (route === "settings") {
      try {
        const presentation = decodeGameMediaSettingsRequest(value);
        const settings = readMediaSettings(
          {
            allowed: options.definition.policy.allowedMedia ?? [],
            granted: await grantedMedia(verifier, credential, player.issuer),
          },
          presentation,
        );
        // The player may have left while the grant was checked.
        if (!store.membership(gameId, viewer)) return json({ error: "unknown-game" }, 404);
        return json(settings, 200);
      } catch (error) {
        if (error instanceof ContractDecodeError) return json({ error: "invalid-body" }, 400);
        throw error;
      }
    }
    if (!uploads && route !== "open")
      return json(
        {
          error: "media_uploads_off",
          reason: "This world isn't taking files.",
        },
        503,
      );
    if (!uploads || route === "open" || route === "file") {
      const { allowedMedia = [], bringing, entities } = options.definition.policy;
      const { tenantId, worldId } = guestScope() as unknown as RuntimeScope;
      try {
        const opened = await openGameMedia(
          route === "file" ? "file" : "open",
          {
            uploads,
            store,
            world: { tenantId, worldId },
            allowed: allowedMedia,
            granted: await grantedMedia(verifier, credential, player.issuer),
            authored: (thing) => {
              const media = authoredMedia(entities, thing) ?? { words: "" };
              return { ...media, carried: carriesAsset(entities, media.assetId) };
            },
            bringing,
            fresh: (pass, thing) => freshPlay(pass, gameId, viewer, thing),
          },
          value as Record<string, unknown>,
          { gameId, viewer },
        );
        return opened instanceof Response ? opened : json(opened.body, opened.status);
      } catch (error) {
        if (error instanceof ContractDecodeError)
          return json({ error: "invalid-body", reason: error.message }, 400);
        throw error;
      }
    }
    const { withdraw, stored } = takingOut(gameId, viewer);
    try {
      const { status, body: answer } = await answerGameMedia(
        {
          uploads,
          store,
          scope: guestScope() as unknown as RuntimeScope,
          // A cave and an expedition play by their own closed rules, which take nothing in.
          policy:
            rulesOfPlay?.cave || rulesOfPlay?.expedition
              ? undefined
              : options.definition.policy.bringing,
          withdraw,
        },
        route,
        value as Record<string, unknown>,
        { gameId, viewer, owner },
        { body: request.body, length: request.headers.get("content-length") },
      );
      stored();
      return json(answer, status);
    } catch (error) {
      if (error instanceof ContractDecodeError)
        return json({ error: "invalid-body", reason: error.message }, 400);
      throw error;
    }
  }

  /** The game a request's answer is about, where its media's words may be added; or undefined. */
  const gameOf = (path: string) =>
    /^\/(?:v1\/private-games|internal\/private-game-(?:events|actions))\/([a-f0-9-]{36})(?:\/|$)/u.exec(
      path,
    )?.[1];

  async function handle(
    request: Request,
    verifier: TrustedIssuers,
    inspectOwner: InspectOwner | undefined,
    choose: CaveChooser | undefined,
    referee: RefereePort | undefined,
    hints: HintPort | undefined,
    talk: TalkPort | undefined,
    arrived?: number,
  ): Promise<Response> {
    const { pathname: path, searchParams } = new URL(request.url);
    const media = gameMediaRoute(path);
    if (media) return mediaRoute(request, verifier, inspectOwner, media);
    // Public requests select a view. Only the private MCP binding can pass a saved act.
    const internal = /^\/internal\/turn-media\/([a-f0-9-]{36})\/(preferences|render)$/u.exec(path);
    const turn = internal ?? /^\/v1\/private-games\/([a-f0-9-]{36})\/media\/turn$/u.exec(path);
    if (turn && request.method === "POST") {
      const credential = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
      const player = credential && (await verifier.verifyToken(credential).catch(() => undefined));
      if (!credential || !player || player.callerKind === "service") return denied();
      const viewer = await viewerId(player);
      const id = turn[1]!;
      try {
        const input = record(
          internal ? await request.json() : JSON.parse((await body(request, MAX_COMPLETION)) ?? ""),
          "turn",
        );
        if (internal?.[2] === "preferences") {
          const choices = store.turnPreferences(id, viewer, {
            ...(typeof input.pictures === "boolean" && { pictures: input.pictures }),
            ...(typeof input.sound === "boolean" && { sound: input.sound }),
          });
          return choices ? json(choices) : denied();
        }
        exactKeys(
          input,
          internal ? ["answer"] : ["turnMedia"],
          ["presents", "clip", ...(internal ? ["turnMedia"] : [])],
          "turn",
        );
        const choices = store.turnPreferences(id, viewer);
        if (!choices) return denied();
        const defaults = choices.pictures
          ? choices.sound
            ? "both"
            : "pictures"
          : choices.sound
            ? "sound"
            : undefined;
        if (input.turnMedia === undefined && !defaults) return json({ content: [] });
        const asked = literal(
          input.turnMedia === undefined ? defaults : input.turnMedia,
          ["pictures", "sound", "both", "painting", "strip", "radio", "available"] as const,
          "turnMedia",
        );
        const presents = literal(
          input.presents === undefined ? "text" : input.presents,
          CLIENT_PRESENTS,
          "presents",
        );
        const clip = input.clip;
        if (
          clip !== undefined &&
          (asked !== "radio" || typeof clip !== "string" || !/^[0-9a-f]{64}$/u.test(clip))
        )
          return json({ error: "invalid-body" }, 400);
        const factory = options.worldMedia?.();
        const grant = async () => ({
          allowed: options.definition.policy.allowedMedia ?? [],
          granted: store.membership(id, viewer)
            ? await grantedMedia(verifier, credential, player.issuer)
            : [],
        });
        if (asked === "available")
          return json({
            version: 1,
            available: availableMedia(factory, await grant()),
            content: [],
          });
        const saved =
          !internal || asked === "strip" || asked === "painting"
            ? store.observe(id, viewer, null)
            : undefined;
        function current() {
          if (!saved) return;
          const game = lookedAt(id, saved.journal);
          return playerAnswer((game.visitor(viewer) ?? game).read(), narrator);
        }
        const answer =
          internal && asked !== "painting" ? record(input.answer, "answer") : current();
        if (!answer || answer.gameId !== id || answer.guestId !== viewer) return denied();
        const media = factory
          ? await worldTurn(
              factory,
              {
                scope: guestScope() as unknown as RuntimeScope,
                holder: JSON.stringify(["game", id, viewer]),
                grant,
                presents,
                answer,
                ...(clip && { clip }),
                automatic: asked === "radio",
                privateGame: true,
                ...(asked === "painting" && {
                  shelfPrivacy: gamePaintingPrivacy(
                    decodeAnswer(JSON.parse(JSON.stringify(answer))),
                  ),
                }),
                bandHistory: () => saved && paintingHistory(saved.journal, viewer, answer),
                story: async () => saved && privatePanels(saved.journal, viewer, answer),
                players: async () =>
                  (store.observe(id, viewer, null)?.journal ?? []).flatMap((entry) =>
                    entry.kind === "started" || entry.kind === "joined" ? (entry.name ?? []) : [],
                  ),
              },
              asked,
            )
          : {
              content: (asked === "both"
                ? ["Picture", "Sound clip"]
                : [asked === "sound" ? "Sound clip" : asked === "pictures" ? "Picture" : asked]
              ).map((name) => ({ type: "text", text: name + " unavailable. Media is off." })),
            };
        const currentChoices = store.turnPreferences(id, viewer);
        if (
          !currentChoices ||
          currentChoices.pictures !== choices.pictures ||
          currentChoices.sound !== choices.sound
        )
          return denied();
        return json({ version: 1, ...(!internal && !clip && { answer }), ...media });
      } catch (error) {
        if (error instanceof ContractDecodeError || error instanceof SyntaxError)
          return json({ error: "invalid-body" }, 400);
        throw error;
      }
    }
    const observation = /^\/internal\/private-game-events\/([a-f0-9-]{36})$/u.exec(path);
    if (observation && request.method === "GET") {
      const credential = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
      const player = credential && (await verifier.verifyToken(credential).catch(() => undefined));
      if (!player || player.callerKind === "service") return denied();
      const owner = await viewerId(player);
      const after = searchParams.has("after") ? Number(searchParams.get("after")) : null;
      // Cursors count the caller's own journal: another visitor's turns never move them.
      const whole = store.observe(observation[1]!, owner, null);
      if (!whole) return denied();
      const shared =
        after === null || after <= 0
          ? after
          : (ownJournal(whole.journal, owner).entries[after - 1]?.shared ?? whole.journal.length);
      const saved = after === null ? whole : store.observe(observation[1]!, owner, shared);
      if (!saved) return denied();
      const { status, journal } = saved;
      const mine = ownJournal(journal, owner).entries;
      const position = mine.length;
      if (searchParams.has("place")) {
        const session = lookedAt(observation[1]!, journal);
        const game = session.visitor(owner) ?? session;
        const { place, exits } = game.scene();
        return json({ status, position, place, exits, light: game.read().light });
      }
      if (after === null || !searchParams.has("perceptions")) return json({ status, position });
      const { entities } = options.definition.policy;
      const perceptions = mine.flatMap(({ entry, position, shared }) =>
        entry.kind === "perception" && position > after
          ? [
              {
                position,
                perception: { ...entry.perception, ...authoredShown(entities, journal, shared) },
              },
            ]
          : [],
      );
      return json({ status, position, perceptions });
    }
    const keyed = /^\/internal\/private-game-actions\/([a-f0-9-]{36})\/([^/]+)$/u.exec(path);
    if (keyed && request.method === "POST") {
      const credential = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
      const player = credential && (await verifier.verifyToken(credential).catch(() => undefined));
      if (!player || player.callerKind === "service") return denied();
      const owner = await viewerId(player);
      const gameId = keyed[1]!;
      const actionId = keyed[2]!;
      if (!ACTION_ID.test(actionId)) return json({ error: "invalid-action-id" }, 400);
      if (!store.peek(gameId, owner)) return denied();
      let value: unknown;
      try {
        value = JSON.parse((await body(request, MAX_ANSWER)) ?? "");
      } catch {}
      const { request: sent, answer } = (value ?? {}) as Record<string, unknown>;
      if (typeof sent !== "string" || (answer !== undefined && typeof answer !== "string"))
        return json({ error: "invalid-body" }, 400);
      const asked = actionDigest(sent);
      const key = `${gameId}/${owner}/${actionId}`;
      for (let turn = acting.get(key); turn; turn = acting.get(key)) await turn;
      // No await from here to the store, so no act under the key starts between them.
      const stored = store.actionAnswer(gameId, owner, actionId, asked, answer);
      if (!stored) return json({ taken: false });
      if (stored.request !== asked) return json({ taken: true, same: false });
      return json({
        taken: true,
        same: true,
        status: stored.status,
        body: JSON.parse(stored.body),
      });
    }
    if (path === "/internal/retire-worlds" && request.method === "POST") {
      const digests: unknown = await request.json();
      if (
        !Array.isArray(digests) ||
        !digests.every((d) => typeof d === "string" && /^[a-f0-9]{64}$/u.test(d))
      )
        return json({ error: "invalid-body" }, 400);
      const retired = new Set(digests);
      store.retireWorlds(digests, (subject) => {
        const world = passGuest({ subject, id: null })?.world;
        return world !== undefined && retired.has(playDigest(world.worldId));
      });
      return new Response(null, { status: 204 });
    }
    if (
      (path === "/internal/guest-actions" || path === "/internal/member-actions") &&
      request.method === "POST"
    ) {
      let value: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse((await body(request, MAX_ANSWER)) ?? "");
        if (parsed && typeof parsed === "object") value = parsed as Record<string, unknown>;
      } catch {}
      let owner: string;
      let destination: string;
      if (path === "/internal/member-actions") {
        // Internal binding only. MCP has authenticated the principal and checked the destination.
        const scope = guestWorld(value.scope);
        if (!scope || typeof value.member !== "string") return json({ error: "invalid-body" }, 400);
        destination = scope.worldId;
        owner = fingerprint(
          JSON.stringify([
            "member",
            value.member,
            guestScope().tenantId,
            scope.worldId,
            scope.timelineId,
          ]),
        );
      } else {
        const bearer = /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
        const verified = bearer && (await verifier.verifyToken(bearer).catch(() => undefined));
        if (!verified || verified.callerKind === "service" || verified.issuer !== guest.issuer)
          return json({ error: "invalid-token" }, 401);
        // A key belongs to the guest in the world their token plays in: the same key in another world is
        // another act, and neither its answer nor its kept bytes cross over.
        const { tenantId, worldId, timelineId } = tokenScope(verified);
        destination = worldId;
        owner = fingerprint(
          JSON.stringify([await viewerId(verified), tenantId, worldId, timelineId]),
        );
      }
      const { key, request: sent, step, holder, bytes, listener, replaces, answer } = value;
      if (
        typeof key !== "string" ||
        key.length < 1 ||
        key.length > 64 ||
        typeof sent !== "string" ||
        [holder, bytes, listener, replaces, answer].some(
          (kept) => kept !== undefined && typeof kept !== "string",
        )
      )
        return json({ error: "invalid-body" }, 400);
      const sensitive = await screenSensitiveText([key], authoredValues);
      if (sensitive) return json(sensitiveTextRefusal(sensitive), SENSITIVE_TEXT_STATUS);
      const asked = actionDigest(sent);
      const digest = playDigest(destination);
      const at = (step: GuestActionStep) =>
        store.guestAction(digest + ":" + owner, key, asked, step);
      const wake = `guest-action\n${owner}\n${key}`;
      const hook = options.onGuestAction ?? (() => undefined);
      if (step === "claim") {
        await options.registerPlay?.(destination);
        const claim = crypto.randomUUID();
        const state = at({ claim });
        if (state.state !== "run") return json(state);
        await hook("claim", key);
        // A takeover changes the holder but keeps the original operation until the key expires.
        const operation = fingerprint(JSON.stringify([owner, key, asked, state.createdAt]));
        return json({
          ...state,
          ...(state.bytes && { bytes: attemptEnvelope(state.bytes, sent) }),
          holder: claim,
          operation,
        });
      }
      if (step === "bytes" && typeof holder === "string" && typeof bytes === "string") {
        const state = at({
          holder,
          bytes: attemptEnvelope(bytes),
          ...(typeof listener === "string" && { listener }),
          ...(typeof replaces === "string" && { replaces }),
        });
        await hook("bytes", key);
        return json(state);
      }
      if (step === "check" && typeof holder === "string") {
        // Just before the holder observes: it reads nothing unless it still holds its claim.
        await hook("check", key);
        return json(at({ check: holder }));
      }
      if (step === "answer" && typeof answer === "string") {
        await hook("answer", key);
        const state = at({ answer });
        notify(wake);
        return json(state);
      }
      if ((step === "release" || step === "held") && typeof holder === "string") {
        const state = at({ release: holder, held: step === "held" });
        notify(wake);
        return json(state);
      }
      if (step === "wait") {
        // Another call runs the key: wait for its answer, up to the longest perceptions wait.
        await hook("wait", key);
        const deadline = now() + MAX_WAIT_MS;
        for (;;) {
          const state = at({});
          const left = deadline - now();
          if (state.state !== "running" || left <= 0 || closing) return json(state);
          // Woken when this handler keeps or releases it; a claim kept elsewhere is checked often.
          await nextPerception(wake, Math.min(left, 250));
        }
      }
      return json({ error: "invalid-body" }, 400);
    }
    // Only the MCP adapter calls the games handler directly. The public router serves /v1/private-games.
    if (request.method === "GET" && path === "/internal/guest-narrator")
      return json({ narrator: narrator ?? null });
    if (request.method === "GET" && path === "/internal/guest-scope")
      return json({ scope: guestScope() });
    if (path === "/v1/private-games/guest") return sharedGuest(request, verifier);
    if (path === "/internal/program-guests") return programGuest(request, verifier);
    if (path === "/v1/private-games/passes") return issuePass(request, verifier);
    if (path === "/v1/private-games/carry-on") return carryOn(request, verifier);
    // A feed wait's deadline is fixed once, when the request first arrives; every retry
    // after an empty wake measures the time left against it.
    const deadline = arrived ?? now() + (feedQuery(searchParams)?.waitMs ?? 0);
    // Only the local Worker forwards this request after the runtime inspector admits it.
    const worldCosts = request.method === "POST" && path === "/v1/runtime/model-costs/query";
    const list = request.method === "GET" && path === "/v1/private-games";
    // A trusted program starts a guest's game and later resumes it as that guest (issue 1602). Only
    // the MCP adapter sends these paths over the private games binding, as with those above.
    const program =
      request.method === "POST"
        ? /^\/internal\/program-games(?:\/([^/]+)\/resume)?$/u.exec(path)
        : null;
    const resumedId = program?.[1];
    const programStart = program !== null && resumedId === undefined;
    const start = programStart || (request.method === "POST" && path === "/v1/private-games");
    if (start && options.definition.policy.livingOnly)
      return refused(
        { code: "living-only", reason: "Start a private world with play_start." },
        409,
      );
    const join = request.method === "POST" && path === "/v1/private-games/join";
    const route = /^\/v1\/private-games\/([^/]+)(?:\/([^/]+))?$/u.exec(path);
    const complete =
      request.method === "POST" &&
      /^\/v1\/private-games\/([^/]+)\/calls\/([1-9]\d*|[0-9a-f-]{36})\/complete$/u.exec(path);
    const invitations =
      request.method === "POST" &&
      /^\/v1\/private-games\/([^/]+)\/invitations(\/withdraw)?$/u.exec(path);
    const id =
      join || programStart
        ? undefined
        : complete
          ? complete[1]
          : invitations
            ? invitations[1]
            : (resumedId ?? route?.[1]);
    const operation = start
      ? "start"
      : join
        ? "join"
        : invitations
          ? invitations[2]
            ? "withdraw"
            : "invite"
          : resumedId !== undefined
            ? "resume"
            : (route?.[2] ?? "answer");
    const read =
      request.method === "GET" &&
      [
        "answer",
        "why",
        "score",
        "why-score",
        "journal",
        "recap",
        "hint",
        "guest-hint",
        "way-back",
        "actions",
        "look",
        "calls",
        "costs",
        "perceptions",
        "history",
      ].includes(operation);
    const copy = request.method === "POST" && operation === "copy";
    // A visitor leaves a shared game, or the leading visitor removes another.
    const departure =
      request.method === "POST" && (operation === "leave" || operation === "remove");
    // A visitor's own agreement to be told of news while they are away (issue 2085).
    const news =
      (request.method === "GET" || request.method === "POST") && operation === "news" && !!id;
    const write =
      request.method === "POST" &&
      ["act", "undo", "start-over", "restart", "calls", "hint", "assists"].includes(operation);
    const ownerOnly =
      list ||
      worldCosts ||
      (id && (copy || (read && (operation === "calls" || operation === "costs"))));
    if (!inspectOwner && ownerOnly) return json({ error: "owner-route-not-hosted" }, 501);
    if (
      !start &&
      !join &&
      !list &&
      !worldCosts &&
      !(id && (read || write || copy || resumedId || complete || invitations || departure || news))
    )
      return json({ error: "unknown-route" }, 404);

    const auth = request.headers.get("authorization");
    let token: string | undefined;
    let source: GameEvent[] | undefined;
    let copier: Awaited<ReturnType<InspectOwner>>;
    if (copy && id) {
      const bearer = /^Bearer (\S+)$/iu.exec(auth ?? "")?.[1];
      if (!bearer) return json({ error: "invalid-token" }, 401);
      const caller = await verifier.verifyToken(bearer).catch(() => undefined);
      if (!caller || caller.callerKind === "service") return json({ error: "invalid-token" }, 401);
      const callerId = await viewerId(caller);
      copier = await inspector(verifier, inspectOwner, bearer, caller);
      if (!copier) {
        store.denyInspection(id, callerId, operation);
        return denied();
      }
      source = store.inspectJournal(id);
      store.audit(callerId, id, operation, source ? "allow" : "deny");
      if (!source) return denied();
      // Each visitor of a shared game has their own place and things; no one copy replays them all.
      if (sharedJournal(source))
        return json(
          { error: "shared-game", reason: "A game someone joined can't be copied." },
          409,
        );
      // An item has one owner, who can delete it wherever it is; a copy would escape them.
      if (broughtInto(source))
        return json(
          {
            error: "media-brought",
            reason: "A game with a photo or recording someone brought can't be copied.",
          },
          409,
        );
    }
    let hosting: { host: string; subject: string } | undefined;
    if (program) {
      const notHost = () =>
        refused(
          { code: "not-host", reason: "Only the program that started this game can resume it." },
          403,
        );
      const bearer = /^Bearer (\S+)$/iu.exec(auth ?? "")?.[1];
      const caller = bearer && (await verifier.verifyToken(bearer).catch(() => undefined));
      if (!caller || caller.callerKind === "service")
        return refused(
          { code: "untrusted-host", reason: "This world does not trust the caller." },
          401,
        );
      if (caller.issuer === guest.issuer) return notHost();
      const host = await viewerId(caller);
      if (programStart) hosting = { host, subject: crypto.randomUUID() };
      else if (id) {
        // Unknown, expired and other callers' games answer alike, so none is revealed.
        const game = store.startedBy(id, host);
        if (!game) return notHost();
        if (game.status !== "playing")
          return refused({ code: "game-finished", reason: "This game has ended." }, 409);
        hosting = { host, subject: game.subject };
      }
      if (hosting) token = await mintGuest(hosting.subject);
    }
    if (source || ((start || join) && auth === null)) token = await mintGuest();
    const credential = token ?? /^Bearer (\S+)$/iu.exec(auth ?? "")?.[1];
    if (!credential) {
      if (list) store.audit("anonymous", null, "list", "deny");
      return json({ error: "invalid-token" }, 401);
    }
    const verified = await verifier.verifyToken(credential).catch(() => undefined);
    const player = verified && verified.callerKind !== "service" ? verified : undefined;
    const playerId = player && (await viewerId(player));
    const viewer =
      (read || list || worldCosts) &&
      player &&
      (await inspector(verifier, inspectOwner, credential, player));
    const missing = () => json({ error: "unknown-game" }, 404);
    if (list) {
      const actor = verified ? await viewerId(verified) : "anonymous";
      if (!viewer) {
        store.audit(actor, null, "list", "deny");
        return json({ error: "forbidden" }, 403);
      }
      const input = listPage(searchParams);
      if (!input) {
        store.audit(actor, null, "list", "deny");
        return json({ error: "invalid-page" }, 400);
      }
      return json(await store.list(actor, input.limit, input.cursor));
    }
    if (worldCosts) {
      const input = (await request.json()) as typeof options.scope & {
        fromMs: number;
        toMs: number;
        groupBy: "world" | "day";
      };
      const { tenantId, worldId, timelineId } = options.scope;
      if (
        !playerId ||
        !viewer ||
        input.tenantId !== tenantId ||
        input.worldId !== worldId ||
        input.timelineId !== timelineId
      ) {
        if (playerId) store.audit(playerId, null, "costs", "deny");
        return denied();
      }
      return json(store.costs(input, playerId));
    }
    if (read && (operation === "calls" || operation === "costs") && id) {
      if (!playerId || !viewer) {
        if (playerId) store.denyInspection(id, playerId, operation);
        return json({ error: "forbidden" }, 403);
      }
      if (operation === "costs") {
        const result = store.costs(id, playerId);
        return result ? json(result) : missing();
      }
      const cursor = page(searchParams);
      if (!cursor) {
        store.denyInspection(id, playerId, operation);
        return json({ error: "invalid-page" }, 400);
      }
      const calls = store.inspect(
        id,
        viewer.principalId,
        viewer.conversation,
        cursor.after,
        cursor.limit,
      );
      return calls ? json({ calls }) : missing();
    }
    if (!player || !playerId) return json({ error: "invalid-token" }, 401);
    const identity = { issuer: player.issuer, subject: player.subject };
    const owner = playerId;
    const issuer = { issue: () => ({ gameId: crypto.randomUUID(), guestId: owner }) };
    // What a character is asked to answer from quotes the media's words, read as they are now.
    const quoting = id ? { words: (mediaId: string) => store.media.words(id, mediaId) } : undefined;
    // The caller's own session; an inspecting owner outside the game reads the starter's.
    const own = (game: Session) => game.visitor(owner) ?? game;
    // The session this request's stored change left, and the journal it stands at.
    let left: { journal: readonly GameEvent[]; session: Session } | undefined;
    const inspect = !!viewer;
    let text: string | undefined | null;
    try {
      text = await body(request, complete ? MAX_COMPLETION : MAX_BODY);
    } catch {
      text = null;
    }
    // An invitation is a random secret the runtime issued, not words a visitor wrote.
    let invitation: string | undefined;
    if (operation === "join" || operation === "withdraw") {
      try {
        const value: unknown = JSON.parse(text ?? "");
        if (value && typeof value === "object" && "invitation" in value)
          if (typeof value.invitation === "string") invitation = value.invitation;
      } catch {}
    }
    const sensitive = await screenSensitiveText(
      sentTexts(request, text, searchParams).filter((sent) => sent !== invitation),
      authoredValues,
    );
    if (sensitive) return json(sensitiveTextRefusal(sensitive), SENSITIVE_TEXT_STATUS);
    if (news && id) {
      const change = request.method === "POST" ? parseNewsChange(text ?? "[]") : undefined;
      if (request.method === "POST" && !change)
        return json(
          { error: text === undefined ? "request-too-large" : "invalid-body" },
          text === undefined ? 413 : 400,
        );
      const offered = offeredNews(options.definition.policy.game);
      const kept = store.news(id, owner, offered, change);
      if (!kept) return missing();
      if (typeof kept === "string") return refused({ code: "news-refused", reason: kept }, 400);
      return json({
        ...kept.agreement,
        used: kept.used,
        offered: offered.map((kind) => ({ kind, description: NEWS_KINDS[kind] })),
      });
    }
    if (complete && id) {
      const target = ACTION_ID.test(complete[2]!) ? complete[2]! : Number(complete[2]);
      let value: ReturnType<typeof completion>;
      try {
        if (text && (typeof target === "string" || Number.isSafeInteger(target)))
          value = completion(JSON.parse(text));
      } catch {
        value = undefined;
      }
      const result = store.complete(id, owner, target, value);
      if (typeof result === "number") {
        if (value?.modelCalls.length) {
          observePrivateCalls(options.worldId, value.modelCalls, microdollars, host);
        }
        return json({ sequence: result });
      }
      const error = result;
      if (error === "invalid-completion")
        return text === undefined
          ? json({ error: "request-too-large" }, 413)
          : json({ error }, 400);
      return json({ error }, error === "call-completed" ? 409 : 404);
    }
    let note: ReturnType<typeof callNote>;
    try {
      note = callNote(request.headers.get("Clockgrove-Call"), operation, MAX_BODY);
    } catch {
      note = undefined;
    }
    let input: GameAction | undefined;
    // An examination, answered from the current view without spending a turn.
    let examined: Examination | undefined;
    let enabled: boolean | undefined;
    // The name a visitor starts or joins with, as sent.
    let name: string | undefined;
    // The visitor the leading visitor removes, by the handle look's people show.
    let personId: string | undefined;
    // What a visitor agrees to as they start, join or copy a game.
    let agree: readonly "harm"[] | undefined;
    // Exactly the object's `keys`, `required` among them, each a string; `agree` where a key.
    function strings(required: readonly string[], keys: readonly string[]) {
      let value: unknown;
      try {
        value = JSON.parse(text || "{}");
      } catch {
        return;
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      const { agree: agreed, ...rest } = value as Record<string, unknown>;
      if (agreed !== undefined) {
        agree = keys.includes("agree") ? agreement(agreed) : undefined;
        if (!agree) return;
      }
      const entries = Object.entries(rest);
      if (
        entries.some(([key, field]) => !keys.includes(key) || typeof field !== "string") ||
        required.some((key) => !(key in value))
      )
        return;
      return rest as Record<string, string>;
    }
    function validate() {
      if (!note) return "invalid-call";
      if (text === null) return "invalid-body";
      if (text === undefined) return "request-too-large";
      if (source) {
        let value: unknown;
        try {
          value = JSON.parse(text);
        } catch {
          return "invalid-body";
        }
        if (value && typeof value === "object" && "agree" in value) {
          const { agree: agreed, ...rest } = value;
          agree = agreement(agreed);
          if (!agree) return "invalid-body";
          value = rest;
        }
        if (
          !value ||
          typeof value !== "object" ||
          Object.keys(value).length !== 1 ||
          !("position" in value) ||
          typeof value.position !== "number" ||
          !Number.isInteger(value.position)
        )
          return "invalid-body";
        const { position } = value;
        if (position < 1 || position > source.length) return "unknown-event";
        // Include all consequences of the selected action.
        let end = position;
        while (
          source[end]?.kind === "hearing" ||
          source[end]?.kind === "point" ||
          source[end]?.kind === "hint" ||
          source[end]?.kind === "perception"
        )
          end++;
        source = source.slice(0, end);
      } else if (operation === "start" || operation === "join" || operation === "withdraw") {
        const value = strings(
          operation === "start" ? [] : ["invitation"],
          operation === "start"
            ? ["name", "agree"]
            : operation === "withdraw"
              ? ["invitation"]
              : ["invitation", "name", "agree"],
        );
        if (!value) return "invalid-body";
        name = value.name;
      } else if (departure && operation === "remove") {
        const value = strings(["personId"], ["personId"]);
        if (!value) return "invalid-body";
        personId = value.personId;
      } else if (operation === "assists") {
        try {
          const value: unknown = JSON.parse(text);
          if (
            !value ||
            typeof value !== "object" ||
            Object.keys(value).length !== 1 ||
            !("enabled" in value) ||
            typeof value.enabled !== "boolean"
          )
            return "invalid-body";
          enabled = value.enabled;
        } catch {
          return "invalid-body";
        }
      } else if (operation === "act") {
        try {
          const value: unknown = JSON.parse(text);
          examined = examination(value);
          if (examined) return undefined;
          input = action(value);
          if (!input) return "invalid-action";
        } catch {
          return "invalid-body";
        }
      } else if (text && !/^\s*\{\s*\}\s*$/u.test(text)) return "invalid-body";
      return undefined;
    }
    const error = validate();
    // A keyed act's request is its body as sent, so an identical repeat matches even when refused.
    const asked = operation === "act" && typeof text === "string" ? actionDigest(text) : null;
    if (error === "unknown-event") return json({ error }, 404);
    const invalid = () => json({ error }, error === "request-too-large" ? 413 : 400);
    if ((operation === "invite" || operation === "withdraw") && id) {
      if (error) return invalid();
      // Anyone outside the game learns no more than about an unknown game, with the same reason.
      const notYours = () =>
        refused({ code: "unknown-game", reason: "You are not playing a game with that id." }, 404);
      const member = store.membership(id, owner);
      if (!member) return notYours();
      const notStarter = () =>
        refused(
          { code: "not-starter", reason: "Only the visitor who leads this game can do that." },
          403,
        );
      if (!member.leads) return notStarter();
      if (operation === "withdraw") {
        const result = await store.withdraw(id, owner, invitation!);
        if (result === "ok") return json({ withdrawn: true });
        if (result === "not-starter") return notStarter();
        if (result === "unknown-invitation")
          return refused(
            { code: result, reason: "That invitation is not waiting to be used." },
            404,
          );
        return notYours();
      }
      const seat = () => seatRefusal(store.peek(id, owner));
      const full = seat();
      if (full) return refused(full, 409);
      const result = await store.invite(id, owner, maximum);
      if (result === undefined) return notYours();
      if (result === "not-starter") return notStarter();
      if (typeof result === "string")
        return refused(seat() ?? { code: result, reason: invitationRefusals[result] }, 409);
      return json({ ...result, expiresAt: new Date(result.expiresAt).toISOString() });
    }
    if (departure && id) {
      if (!note || error) return invalid();
      const departNote = note;
      const result = store.depart(id, owner, (saved) => {
        const game = resumed(id, issuer, saved.journal);
        const mine = own(game);
        const departed = operation === "leave" ? owner : visitorAt(saved.journal, personId!);
        const answer = operation === "leave" ? mine.leave() : mine.remove(departed ?? "");
        if (answer.refusal)
          return {
            response: refused(answer.refusal, departureStatus[answer.refusal.code] ?? 409),
            call: callRecord(departNote, answer.refusal.code),
          };
        const journal = game.snapshot().journal;
        const [leading] = game.visitors();
        const session = game.visitor(leading!.guestId) ?? game;
        left = { journal, session };
        return {
          response: json(operation === "leave" ? { left: true } : { removed: true }),
          call: callRecord(departNote, operation === "leave" ? "left" : "removed"),
          next: {
            answer: session.read(),
            standing: game.standing(),
            journal,
            rows: game.gameRows(),
            departed: departed!,
          },
        };
      });
      if (!result) return missing();
      if (left) keepSession(id, left.journal, left.session);
      // The others' feeds now tell of the departure.
      notify(id);
      return result;
    }
    if (join) {
      if (!note || error) return invalid();
      const world = createPrivateGameWorld(options.definition, issuer);
      const unfit =
        (name === undefined ? undefined : world.nameRefusal(name)) ?? world.agreementRefusal(agree);
      if (unfit) return refused(unfit, 400);
      const { opening } = options.definition.policy;
      const goal = statedGoal(options.definition.policy.game);
      const joinNote = note;
      let into: string | undefined;
      const result = await store.join(invitation!, owner, (saved, gameId) => {
        // A visitor who left or was removed never joins the game again; their invitation stays.
        if (visited(saved.journal, owner))
          return {
            response: refusedInvitation(),
            call: callRecord(joinNote, "invitation-refused"),
          };
        const game = resumed(gameId, issuer, saved.journal, world);
        const joined = world.join(issuer, game, {
          ...(name !== undefined && { name }),
          ...(agree && { agree }),
        });
        if (!joined.ok) {
          const { refusal } = joined;
          const named = refusal.code === "name-invalid" || refusal.code === "name-taken";
          return {
            response: named
              ? refused(refusal, 400)
              : refusal.code === "game-finished"
                ? refused(refusal, 409)
                : refusedInvitation(),
            call: callRecord(joinNote, refusal.code),
          };
        }
        const journal = joined.session.snapshot().journal;
        left = { journal, session: game };
        into = gameId;
        return {
          response: json({
            ...(opening && { opening }),
            ...(goal && { goal }),
            answer: playerAnswer(joined.session.read(), narrator),
            identity,
            token,
          }),
          call: callRecord(joinNote, "joined", saved.journal.length, journal),
          // Only the simulator counts the game's turns: the store saves its standing.
          next: {
            answer: game.read(),
            standing: game.standing(),
            journal,
            rows: game.gameRows(),
            name: name?.trim() ?? null,
          },
        };
      });
      if (into && left && result instanceof Response && result.ok)
        keepSession(into, left.journal, left.session);
      if (result === "invitation-refused") return refusedInvitation();
      // A finished game says so, as an invitation to it does, at the turn limit as after a win.
      if (result === "game-finished")
        return refused({ code: result, reason: invitationRefusals[result] }, 409);
      if (result === "already-member")
        return refused({ code: result, reason: "You are already in this game." }, 409);
      return result;
    }
    // Ask the referee before the store's transaction, then apply its ruling only while the game
    // still offers the caller the menu it ruled on.
    // A game nobody joined keeps its journal too: any turn since refuses the ruling, as before.
    let peeked:
      | { input: GameAction & { kind: "referee" }; menu: string; journal?: string }
      | undefined;
    // A character's words asked before the transaction stand only while the game would still ask
    // the same: an undo or another turn since that changes what the character knows refuses them.
    let talked: { input: GameAction & { kind: "talk" }; request: string } | undefined;
    // A talk whose words the judge held answers the pack's line without asking a model.
    let unjudged = false;
    const present = (
      journal: NonNullable<ReturnType<typeof store.peek>>,
      talk: GameAction & { kind: "talk" },
    ) =>
      own(
        createPrivateGameWorld(options.definition, issuer, quoting).resume(issuer, journal),
      ).characterTalk(talk).ok;
    // Settles this request's act reservation; it holds until the store recorded or refused the act.
    let settle: (() => void) | undefined;
    function hold(key: string) {
      let done = () => {};
      const turn = new Promise<void>((resolve) => {
        done = resolve;
      });
      acting.set(key, turn);
      settle = () => {
        if (acting.get(key) === turn) acting.delete(key);
        done();
      };
    }
    const actionId = operation === "act" ? searchParams.get("actionId") : null;
    // A malformed action ID is refused before any referee or character choice is paid for.
    if (id && !copy && actionId !== null && !ACTION_ID.test(actionId))
      return json({ error: "invalid-action-id" }, 400);
    // Any act under an ID still in flight is refused before dispatch, whatever action it is.
    if (id && !copy && actionId !== null && acting.has(`${id}/${owner}/${actionId}`))
      return json({ error: "duplicate-action" }, 409);
    // Text others in the game will hear waits for the personal-details judge; nothing is recorded
    // when it holds. A committed action is not judged again: the route answers it as a duplicate.
    if (operation === "act" && id && !copy && !error && input) {
      const journal = store.peek(id, owner);
      const committed = actionId !== null && store.acted(id, owner, actionId);
      const texts = spokenTexts(input);
      if (journal && !committed && texts.length) {
        const scope = guestScope() as unknown as RuntimeScope;
        const caller = { principalId: owner };
        // Heard: another visitor has joined, or someone (a cave's character) is where they are.
        const heard =
          input.kind !== "referee" &&
          (sharedJournal(journal) || own(lookedAt(id, journal)).read().people.length > 0);
        if (heard) {
          // The key stays reserved across the judge and the dispatch, so a keyed retry waits for
          // this act's answer instead of judging and acting beside it; a hold releases it unkept.
          if (actionId !== null) hold(`${id}/${owner}/${actionId}`);
          let answer: Awaited<ReturnType<typeof personalDetailsDoor>>;
          try {
            answer = await personalDetailsDoor({
              port: options.personalDetails,
              texts,
              scope,
              context: caller,
              ticket: request.headers.get(PERSONAL_DETAILS_HEADER),
            });
          } catch (error) {
            settle?.();
            throw error;
          }
          // A character still answers words the judge could not judge (its call refused by a
          // spent budget, failed or late): the pack's line, the words dropped, so nothing unjudged
          // is heard or kept, and the turn is journaled with its answer (issue 1925).
          if (answer?.status === 503 && input.kind === "talk" && present(journal, input)) {
            const { characterId } = input;
            input = {
              kind: "talk",
              characterId,
              answer: { refused: answer.spent ? "budget" : "failed" },
            };
            unjudged = true;
          } else if (answer) {
            settle?.();
            return json(answer.body, answer.status);
          }
        } else
          personalDetailsSeen({ port: options.personalDetails, texts, scope, context: caller });
      }
    }
    // `contested=1` acts on a thing the caller's look no longer lists only when another visitor's
    // turn since the caller's last took it, so the refusal can name that change. Otherwise it is
    // unknown, and nothing is recorded: whether such a thing exists stays the caller's to find.
    if (operation === "act" && id && !copy && !error && input && searchParams.has("contested")) {
      const journal = store.peek(id, owner);
      const world = createPrivateGameWorld(options.definition, issuer);
      if (journal && !own(world.resume(issuer, journal)).contested?.(input)) {
        settle?.();
        return json({ error: "unknown-id" }, 422);
      }
    }
    if (operation === "act" && id && !error && input?.kind === "referee") {
      if (actionId !== null && !ACTION_ID.test(actionId))
        return json({ error: "invalid-action-id" }, 400);
      const journal = store.peek(id, owner);
      if (journal) {
        if (
          actionId &&
          (acting.has(`${id}/${owner}/${actionId}`) || store.acted(id, owner, actionId))
        )
          return json({ error: "duplicate-action" }, 409);
        const menu = own(
          createPrivateGameWorld(options.definition, issuer).resume(issuer, journal),
        ).referee(input);
        if (menu.ok) {
          peeked = {
            input,
            menu: JSON.stringify(menu.request),
            ...(!sharedJournal(journal) && { journal: JSON.stringify(journal) }),
          };
          if (actionId) hold(`${id}/${owner}/${actionId}`);
          try {
            const ruling: RefereeRuling = referee
              ? await referee(menu.request)
              : { refused: "referee-off" };
            input = { ...input, ruling };
          } catch (error) {
            settle?.();
            throw error;
          }
        }
      }
    }
    // Ask for a character's words outside the store's transaction too. The answer is only words:
    // the game journals it on the talk and nothing else follows from it. A committed action is
    // answered from its record, never asked again.
    if (operation === "act" && id && !copy && !error && input?.kind === "talk" && !unjudged) {
      const journal = store.peek(id, owner);
      const committed = actionId !== null && store.acted(id, owner, actionId);
      if (journal && !committed) {
        const asked = own(
          createPrivateGameWorld(options.definition, issuer, quoting).resume(issuer, journal),
        ).characterTalk(input);
        if (asked.ok) {
          if (actionId !== null && !settle) hold(`${id}/${owner}/${actionId}`);
          // A failed call is the pack's line too; play goes on.
          const answer: CharacterAnswer | undefined = talk
            ? await talk(asked.request).catch(() => ({ refused: "failed" as const }))
            : undefined;
          if (answer) {
            talked = { input, request: JSON.stringify(asked.request) };
            input = { ...input, answer };
          }
        }
      }
    }
    // A talk the referee chose is asked of the character as the named talk is, so free words reach
    // the same reply; the game plays it only while the menu and the character's request still hold.
    if (
      operation === "act" &&
      id &&
      !error &&
      peeked &&
      input?.kind === "referee" &&
      input.ruling &&
      "kind" in input.ruling &&
      input.ruling.kind === "act" &&
      input.ruling.act.kind === "talk" &&
      talk
    ) {
      const journal = store.peek(id, owner);
      const chosen: GameAction & { kind: "talk" } = input.ruling.act;
      if (journal) {
        const asked = own(
          createPrivateGameWorld(options.definition, issuer, quoting).resume(issuer, journal),
        ).characterTalk(chosen);
        if (asked.ok) {
          // A failed call is the pack's line too; play goes on.
          const answer: CharacterAnswer = await talk(asked.request).catch(() => ({
            refused: "failed" as const,
          }));
          talked = { input: chosen, request: JSON.stringify(asked.request) };
          input = { ...input, answer };
        }
      }
    }
    // Ask whether a hint reveals something unseen outside the store's transaction too. The game
    // ignores a verdict whose hint or discovery state no longer matches.
    let verdict: HintVerdict | undefined;
    let release: (() => void) | undefined;
    if (hints && operation === "hint" && write && id && !error) {
      // One hint decision per game at a time: an overlapping request waits until the first has
      // committed, then reads the game it left, so the same question is never paid for twice.
      for (let turn = hinting.get(id); turn; turn = hinting.get(id)) await turn;
      const gameId = id;
      hinting.set(
        gameId,
        new Promise<void>((resolve) => {
          release = () => {
            hinting.delete(gameId);
            resolve();
          };
        }),
      );
      try {
        const saved = store.peekRecord(id, owner);
        // Assists that are off refuse the hint in the transaction below; never pay for it first.
        const screen =
          saved?.assists &&
          own(
            createPrivateGameWorld(options.definition, issuer).resume(issuer, saved.journal),
          ).hintScreen?.();
        if (screen) {
          const reveals = await hints(screen).catch(() => undefined);
          if (reveals !== undefined) verdict = { key: screen.key, reveals };
        }
      } catch (error) {
        release?.();
        throw error;
      }
    }
    let rejected = false;
    let stored = false;
    let pass: string | undefined;
    let idle = false;
    const play = () => {
      // A new game is dealt from where the world's dealing stands, never where a game was dealt.
      const dealt = !id || copy ? (store.dealt() as DealStart | undefined) : undefined;
      const world = createPrivateGameWorld(options.definition, issuer, dealt ? { dealt } : quoting);
      const { opening } = options.definition.policy;
      const goal = statedGoal(options.definition.policy.game);
      if (!id || copy) {
        if (!note || error) return invalid();
        if (name !== undefined) {
          // An expedition names no visitor; the simulator says why.
          const solo =
            rulesOfPlay?.expedition &&
            seatRefusal(world.start(issuer, { agree: ["harm"] }).snapshot().journal);
          if (solo) return refused(solo, 409);
          const unfit = world.nameRefusal(name);
          if (unfit) return refused(unfit, 400);
        }
        const unagreed = world.agreementRefusal(agree);
        if (unagreed) return refused(unagreed, 400);
        // A copy holds what its source was dealt, so the source's acts replay on it.
        const first = source?.[0];
        const deal = first?.kind === "started" ? first.deal : undefined;
        const game = world.start(issuer, {
          ...(name !== undefined && { name }),
          ...(agree && { agree }),
          ...(deal && { deal }),
        });
        const next = world.dealt();
        if (next) store.keepDealt(next);
        if (source) {
          // Validate facts under the recorded identity before regenerating them for the guest.
          try {
            world.replay(source);
          } catch {
            return json({ error: "durable_state_corrupt" }, 500);
          }
          // A copier without conversation access gets the player's words redacted.
          replayPrefix(game, copier?.conversation === false ? redactJournal(source) : source);
        }
        const answer = game.read();
        const journal = game.snapshot().journal;
        const created = store.create(
          answer,
          game.standing(),
          owner,
          journal,
          game.gameRows(),
          identity.issuer === guest.issuer,
          callRecord(note, "started", 0, journal),
          json({
            ...(!copy && opening && { opening }),
            ...(!copy && goal && { goal }),
            answer: playerAnswer(answer, narrator),
            identity,
            token,
          }),
          name?.trim() ?? null,
          hosting,
        );
        if (!created) return json({ error: "world-full" }, 409);
        if (created.ok) keepSession(answer.gameId, journal, game);
        return created;
      }
      if (actionId !== null && !ACTION_ID.test(actionId))
        return json({ error: "invalid-action-id" }, 400);
      const result = store.play(id, owner, inspect, actionId, asked, (saved) => {
        if (error || !note)
          return {
            response: invalid(),
            call: callRecord(
              note ?? { tool: operation, app: null, version: null, words: null },
              error ?? "invalid-call",
            ),
          };
        if (operation === "calls") return { call: callRecord(note, "not-understood") };
        const changed = () => {
          if (talked) {
            const asked = own(world.resume(issuer, saved.journal)).characterTalk(talked.input);
            // A talk the game now refuses is refused below, for its own reason.
            if (asked.ok && JSON.stringify(asked.request) !== talked.request) return true;
          }
          if (!peeked) return false;
          if (peeked.journal !== undefined) return JSON.stringify(saved.journal) !== peeked.journal;
          const menu = own(world.resume(issuer, saved.journal)).referee(peeked.input);
          // Another visitor's turn made the action impossible: the act below refuses it, naming
          // the change, and keeps that refusal for why.
          return menu.ok && JSON.stringify(menu.request) !== peeked.menu;
        };
        if (changed())
          return {
            response: json({ error: "game-changed" }, 409),
            call: callRecord(note, "game-changed"),
          };
        const tagged = (data: object) => (saved.assists ? { ...data, assists: true } : data);
        const result = (data: object, status = 200, outcome = "ok") => ({
          response: json(status === 200 ? tagged(data) : data, status),
          call: callRecord(note, outcome),
        });
        const whoLeft = (game: PlayableGameSession, thing: string) => {
          if (!thing || thing.length > 512)
            return result({ error: "invalid-query" }, 400, "invalid-query");
          const left = game.whoLeft?.(thing);
          if (!left) return result({ error: "unknown-thing" }, 404, "unknown-thing");
          if ("refusal" in left) {
            const { code, reason } = left.refusal;
            return result({ error: code, reason }, 409, code);
          }
          const { gameId, guestId } = game.read();
          return result({ gameId, guestId, ...left });
        };
        // An inspecting owner without conversation access never reads the player's words.
        const start = saved.journal[0];
        const conversation =
          !viewer || viewer.conversation || (start?.kind === "started" && start.guestId === owner);
        if (operation === "perceptions") {
          const query = feedQuery(searchParams);
          if (!query) return result({ error: "invalid-query" }, 400, "invalid-query");
          // Once someone joined, each visitor's feed is their own, at their own positions.
          const feed = sharedJournal(saved.journal)
            ? own(world.resume(issuer, saved.journal)).perceptions(query.after)
            : saved.journal.flatMap((entry, index) =>
                entry.kind === "perception" && index + 1 > query.after
                  ? [{ position: index + 1, cause: entry.cause, perception: entry.perception }]
                  : [],
              );
          // The author's own words are in the pack, not the game: they join as the feed leaves.
          const { entities } = options.definition.policy;
          const { entries } = ownJournal(saved.journal, owner);
          const perceptions = feed.map(({ perception, ...entry }) => ({
            ...entry,
            perception: {
              ...(conversation ? perception : redactPerception(perception)),
              ...authoredShown(entities, saved.journal, entries[entry.position - 1]?.shared ?? 0),
            },
          }));
          idle = perceptions.length === 0 && query.waitMs > 0;
          return result({ perceptions });
        }
        if (
          operation === "guest-hint" ||
          (read &&
            searchParams.get("guest") === "1" &&
            (operation === "recap" || operation === "why"))
        ) {
          if (inspect)
            return result({ error: "authorization_refused" }, 403, "authorization_refused");
          const badQuery = () => result({ error: "invalid-query" }, 400, "invalid-query");
          if (operation === "recap") {
            if (searchParams.size !== 1) return badQuery();
            if (sharedJournal(saved.journal)) {
              const { game, turns } = sharedReplay(saved.journal, owner);
              return result(guestRecap(game, rulesOfPlay, turns));
            }
            const game = world.resume(issuer, openingOf(saved.journal));
            const turns = new Map<number, GameAnswer>();
            replayPrefix(game, saved.journal, turns);
            return result(guestRecap(game, rulesOfPlay, turns));
          }
          const game = own(world.resume(issuer, saved.journal));
          if (operation === "guest-hint") {
            const level = searchParams.get("level");
            if (
              searchParams.size !== 1 ||
              !level ||
              !["nudge", "pointer", "answer"].includes(level)
            )
              return badQuery();
            return result(previewHint(game, level));
          }
          const left = searchParams.get("left");
          if (left !== null) return searchParams.size === 2 ? whoLeft(game, left) : badQuery();
          const topic = searchParams.get("topic");
          const event = searchParams.get("event");
          if (searchParams.size === 1 || (searchParams.size === 2 && topic === "refusal"))
            return result({ refusal: saved.refusal && playerRefusal(saved.refusal) });
          if (
            searchParams.size !== 2 ||
            (topic !== "score" && (!event || !/^[1-9]\d*$/u.test(event)))
          )
            return badQuery();
          const why = guestWhy(game, Number(event), topic === "score");
          return why ? result(why) : result({ error: "unknown-event" }, 404, "unknown-event");
        }
        const session = LOOKS.has(operation)
          ? lookedAt(id, saved.journal)
          : resumed(id, issuer, saved.journal, world);
        const game = own(session);
        if (enabled !== undefined) {
          left = { journal: saved.journal, session };
          return {
            response: json({ assists: enabled }),
            call: callRecord(note, "ok"),
            next: {
              journal: saved.journal,
              answer: game.read(),
              standing: game.standing(),
              rows: game.gameRows(),
              assists: enabled,
            },
          };
        }
        if (!saved.assists && ["hint", "way-back", "actions"].includes(operation)) {
          if (operation === "hint" && read) return result({ hint: null });
          rejected = true;
          return result(
            { refusal: { code: "hints-off", reason: "Assists are off." } },
            200,
            "hints-off",
          );
        }
        if (operation === "act" && examined) {
          const view = playerAnswer(game.read(), narrator);
          const said = observed(view, examined, game.scene().things);
          return said === undefined
            ? result({ error: "unknown-id" }, 422, "unknown-id")
            : result({ ...view, observation: said });
        }
        let answer: GameAnswer;
        switch (operation) {
          case "answer":
            return result(inspect ? game.read() : playerAnswer(game.read(), narrator));
          case "resume": {
            // Checked again in the store's transaction: a winning move may land after the check above.
            const now = game.read();
            if (now.outcome === "won" || game.standing().finished) {
              return {
                response: refused({ code: "game-finished", reason: "This game has ended." }, 409),
                call: callRecord(note, "game-finished"),
              };
            }
            return result({ answer: playerAnswer(now, narrator), identity, token });
          }
          case "actions":
            return result({ actions: game.availableActions() });
          // What the caller may know of a thing's changes, or of every change, and why.
          case "history": {
            const thing = searchParams.get("thing");
            if (
              searchParams.size > Number(thing !== null) ||
              (thing !== null && (!thing || thing.length > 512))
            )
              return result({ error: "invalid-query" }, 400, "invalid-query");
            return result(game.thingHistory?.(thing ?? undefined) ?? { changes: [] });
          }
          case "look":
            return result({
              answer: inspect ? game.read() : playerAnswer(game.read(), narrator),
              ...game.scene(),
            });
          case "way-back": {
            const place = searchParams.get("place");
            const value = searchParams.get("occurrence");
            const occurrence = value === null ? undefined : Number(value);
            if (
              !place ||
              searchParams.size !== (value === null ? 1 : 2) ||
              (value !== null && (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(occurrence)))
            )
              return result({ error: "invalid-query" }, 400, "invalid-query");
            return result({ path: game.wayBack(place, occurrence) });
          }
          case "hint": {
            if (read) {
              const off = options.definition.policy.game?.hints?.policy === "off";
              return result({ hint: off ? null : playerHint(playerAnswer(game.read())) });
            }
            const response = game.hint(verdict);
            if ("refusal" in response) {
              rejected = true;
              return result(response, 200, response.refusal.code);
            }
            const journal = game.snapshot().journal;
            stored = true;
            left = { journal, session };
            return {
              response: json(tagged(response)),
              call: callRecord(note, "ok", saved.journal.length, journal),
              next: {
                journal,
                answer: game.read(),
                standing: game.standing(),
                rows: game.gameRows(),
              },
            };
          }
          case "recap":
            return result({ journal: gameJournal(game, false, conversation) });
          case "score":
            return result(playerScore(game.read()));
          case "why-score":
            return result({ points: scorePoints(game, inspect) });
          case "journal":
            return result({
              journal: gameJournal(game, inspect, conversation),
              refusals: saved.refusals.map((r) => explain(r, inspect)),
            });
          case "why": {
            if (!searchParams.size)
              return result({ refusal: saved.refusal && explain(saved.refusal, inspect) });
            const left = searchParams.get("left");
            if (left !== null)
              return searchParams.size === 1
                ? whoLeft(game, left)
                : result({ error: "invalid-query" }, 400, "invalid-query");
            // The causes behind a thing, in words only where this visitor perceived them.
            const about = searchParams.get("chain");
            if (about !== null) {
              if (searchParams.size !== 1 || !about || about.length > 512)
                return result({ error: "invalid-query" }, 400, "invalid-query");
              const chain = game.whyChain?.(about);
              if (!chain) return result({ error: "unknown-thing" }, 404, "unknown-thing");
              const { gameId, guestId } = game.read();
              return result({ gameId, guestId, ...chain });
            }
            const index =
              searchParams.get("event") ??
              searchParams.get("refusal") ??
              searchParams.get("decisions");
            if (searchParams.size !== 1 || !index || !/^[1-9]\d*$/u.test(index))
              return result({ error: "invalid-query" }, 400, "invalid-query");
            const offset = Number(index) - 1;
            const missing = () => result({ error: "unknown-event" }, 404, "unknown-event");
            if (searchParams.has("decisions")) {
              const explanations = game.explanations?.(offset + 1, inspect ? "operator" : "player");
              return explanations ? result({ explanations }) : missing();
            }
            if (searchParams.has("refusal")) {
              const refusal = saved.refusals[offset];
              return refusal ? result({ refusal: explain(refusal, inspect) }) : missing();
            }
            const journal = gameJournal(game, inspect, conversation);
            const event = journal[offset];
            if (!event) return missing();
            // The caller's own entry: once someone joined, positions are each visitor's own.
            const entry = sharedJournal(saved.journal)
              ? game.history()[offset]?.entry
              : saved.journal[offset];
            const cause =
              entry?.kind === "undo"
                ? entry.action
                : entry && "cause" in entry
                  ? entry.cause
                  : undefined;
            return result({ event, cause: cause ? journal[cause - 1] : undefined });
          }
          case "undo":
            answer = game.undo();
            break;
          case "start-over":
          case "restart":
            answer = game.startOver();
            break;
          default:
            if (!input) throw new Error("Missing validated action");
            if (input.kind === "bring") {
              // Read in this transaction, so an item deleted meanwhile is refused.
              const passed = store.media.own(id, owner, input.item);
              if (passed && passed.state !== "erased") {
                const { kind, words } = passed;
                input = { ...input, media: { kind, wordsSha256: fingerprint(words) } };
              }
            }
            // A character chose against this journal; a turn stored meanwhile voids the choice.
            answer =
              live && live.length !== saved.journal.length
                ? {
                    ...game.read(),
                    refusal: {
                      code: "board-changed",
                      reason: "The game changed while a character chose. Look again and retry.",
                    },
                  }
                : game.act(input, live?.decisions);
        }
        rejected = !!answer.refusal;
        if (answer.refusal && !rules.has(answer.refusal.code))
          throw new Error("Unknown refusal code");
        const journal = game.snapshot().journal;
        const win = options.definition.policy.game?.win;
        const directWin = operation === "act" && answer.outcome === "won" && win && "kind" in win;
        stored = true;
        left = { journal, session };
        const shown = playerAnswer(answer, narrator);
        const { media } = shown;
        return {
          response: json(tagged(media && pass ? { ...shown, media: { ...media, pass } } : shown)),
          call: callRecord(
            note,
            answer.refusal?.code ?? (answer.outcome === "won" ? "won" : "ok"),
            saved.journal.length,
            journal,
            answer.refusal ? rules.get(answer.refusal.code) : directWin ? "win" : null,
          ),
          next: { journal, answer, standing: game.standing(), rows: game.gameRows() },
        };
      });
      if (read) {
        store.audit(owner, id, operation, result ? "allow" : "deny");
        return result ?? denied();
      }
      if (stored && result?.ok) notify(id);
      if (left && result?.ok && !inspect) keepSession(id, left.journal, left.session);
      return result ?? missing();
    };
    if (operation === "perceptions" && id) {
      const first = play();
      if (!idle || !first.ok) return first;
      const left = deadline - now();
      // Handover may have woken existing waiters while this request authenticated.
      if (left <= 0 || closing) return first;
      await nextPerception(id, left);
      // The store may already be closed when shutdown ends the wait.
      if (closing) return first;
      // Read again as a new request: the credential and inspection grant are checked anew,
      // and a wake with nothing new waits on toward the same deadline.
      return handle(
        new Request(request.url, request),
        verifier,
        inspectOwner,
        choose,
        referee,
        hints,
        talk,
        deadline,
      );
    }
    if (operation === "act" && id && input?.kind === "play" && "objectId" in input)
      pass = await playPass(id, owner, input.objectId);
    // Ask a cave's characters outside the store's transaction; never hold it over a model call.
    let live: { length: number; decisions: readonly LiveDecisionRecord[] } | undefined;
    if (
      choose &&
      operation === "act" &&
      id &&
      input &&
      !error &&
      options.definition.policy.game?.cave
    ) {
      const saved = store.peek(id, owner);
      if (saved) {
        // A used or in-flight action ID is refused before any billable choice.
        if (actionId !== null && !settle) {
          if (acting.has(`${id}/${owner}/${actionId}`) || store.actionTaken(id, owner, actionId))
            return json({ error: "duplicate-action" }, 409);
          hold(`${id}/${owner}/${actionId}`);
        }
        try {
          const resumed = createPrivateGameWorld(options.definition, issuer).resume(issuer, saved);
          // The characters are asked as the visitor who acts.
          const game = resumed.visitor(owner) ?? resumed;
          live = {
            length: saved.length,
            decisions: (await game.decide?.(input, choose)) ?? [],
          };
        } catch (error) {
          settle?.();
          throw error;
        }
      }
    }
    try {
      return traced();
    } finally {
      settle?.();
      release?.();
    }

    function traced(): Response {
      const parent = currentTrace();
      if (read || operation === "calls" || !parent) return play();
      const spanId = freshTraceId().slice(-16);
      const startMs = now();
      let outcome = "failed";
      try {
        const response = withTrace({ traceId: parent.traceId, spanId }, play);
        if (response.ok) outcome = rejected ? "rejected" : "succeeded";
        return response;
      } finally {
        engineSpan(
          {
            kind: "command",
            gameStarted: start && outcome === "succeeded",
            name: "clockgrove.command",
            traceId: parent.traceId,
            parentSpanId: parent.spanId,
            spanId,
            worldId: options.worldId,
            startMs,
            outcome,
          },
          host,
        );
      }
    }
  }
  return {
    issuers,
    keys,
    /** Answers every request that waits for news as if its time were up, until `on` is false. */
    pause(on: boolean) {
      closing = on;
      if (on) for (const gameId of [...waiters.keys()]) notify(gameId);
    },
    async close() {
      this.pause(true);
      await Promise.allSettled(pending);
    },
    /**
     * Without `inspectOwner` (hosted), the owner-only routes answer 501. With `choose`, a
     * cave's characters make live choices for the player `actor`, recorded for replay. Without
     * `referee`, referee actions are refused. Without `hints`, the name screen judges authored hints.
     * Without `talk`, a character answers the pack's line for when no model answers.
     */
    bind(
      resolveIdentity: IdentityLinkResolver,
      inspectOwner?: InspectOwner,
      choose?: CaveChooser,
      referee?: RefereePort,
      hints?: HintPort,
      talk?: TalkPort,
    ) {
      // Built outside the isolate's issuer cache, which holds the runtime's own issuers.
      const verifier = new TrustedIssuers(
        composeIssuerPorts(JSON.stringify(issuers), JSON.stringify(keys), options.environment).map(
          (port) =>
            port.issuer !== guest.issuer
              ? port
              : {
                  ...port,
                  // Every check of a guest token, the runtime's own included, comes through here.
                  async verify(token: string) {
                    const verified = await port.verify(token);
                    if (await store.tokenEnded(token)) throw new TokenRefusedError("token-expired");
                    return verified;
                  },
                },
        ),
        resolveIdentity,
      );
      return {
        fetch: (request: Request) =>
          request.method === "POST" && new URL(request.url).pathname === "/v1/runtime/runs/inspect"
            ? inspectRun(request, verifier, inspectOwner)
            : withRequestTrace(
                request,
                async () => {
                  const answer = await handle(
                    request,
                    verifier,
                    inspectOwner,
                    choose,
                    referee,
                    hints,
                    talk,
                  );
                  // Words are added only as an answer leaves: whatever the store keeps of it, the
                  // journal and each act's own answer, holds the media's id alone.
                  const gameId = gameOf(new URL(request.url).pathname);
                  if (gameId === undefined) return answer;
                  const kinds = await mediaKinds(request, verifier);
                  return changedAnswer(answer, (body) =>
                    withWords(body, (mediaId) => store.media.words(gameId, mediaId), kinds),
                  );
                },
                host,
              ),
        ledger: (request: Request, ownerPrincipal: Parameters<typeof ledger>[2]) =>
          ledger(request, verifier, ownerPrincipal),

        /** The game's own token check: the world's trusted issuers and its guest issuer. */
        verifyToken: (credential: string) => verifier.verifyToken(credential),
      };
    },
  };
}
