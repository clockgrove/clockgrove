import {
  type ClientPresents,
  ContractDecodeError,
  integer,
  literalVersion,
  mediaTextMetadata,
  record,
  string,
} from "@clockgrove/contracts/client";
import { choice, fieldsAt, list } from "./decode.js";
import { type BoardRequest, image } from "./media-pictures.js";
import { clip, type HearingRequest } from "./media-radio.js";
import { audio } from "./media-sounds.js";
import { decodeTurnAnswer as answer, type TurnAnswer } from "./turn-answer.js";

const form = choice("pictures", "painting", "strip", "sound", "radio");
export type TurnMediaForm = ReturnType<typeof form>;
export type TurnMediaRequest = { readonly presents?: ClientPresents } & (
  | { readonly turnMedia: "radio"; readonly clip?: string }
  | { readonly turnMedia: Exclude<TurnMediaForm, "radio"> | "available" | "both" }
);

const fields = fieldsAt("turn");
const words = fields({ type: choice("text"), text: string }, { _meta: mediaTextMetadata });
function part(value: unknown, path: string) {
  switch (record(value, path).type) {
    case "image":
      return image(value, path);
    case "audio":
      return audio(value, path);
    default:
      return words(value, path);
  }
}
const content = list(part);
const version = (value: unknown, path: string) => {
  literalVersion(value, 1, path);
  return 1 as const;
};
export type VisitorMediaRequest =
  | TurnMediaRequest
  /** What the player chose to keep on (`keepTurnMedia`). */
  | { readonly turnMedia: "preferred"; readonly presents?: ClientPresents }
  | ((BoardRequest | HearingRequest) & { readonly presents?: ClientPresents });

const flag = (value: unknown, path: string) => {
  if (typeof value !== "boolean") throw new ContractDecodeError(path, "expected a boolean");
  return value;
};
export const decodeTurnMediaChoices = fields({ pictures: flag, sound: flag });
export type TurnMediaChoices = ReturnType<typeof decodeTurnMediaChoices>;

const found = fieldsAt("search");
export const decodeMediaSearch = found(
  { status: choice("ok", "unavailable"), message: string },
  {
    candidates: list(
      found(
        { objectId: string, spaceId: string, kind: choice("photograph", "recording") },
        { time: found({ startMs: integer, endMs: integer }) },
      ),
    ),
  },
);
/** What may match, best first, or `unavailable` with no candidates. */
export type MediaSearchResult = ReturnType<typeof decodeMediaSearch>;

export interface TurnMediaResult {
  readonly version: 1;
  readonly content: readonly ReturnType<typeof part>[];
  readonly available?: readonly TurnMediaForm[];
  readonly answer?: TurnAnswer;
  readonly clip?: string;
}

/** Select only presentation fields, even when a caller supplies a wider object. */
export function turnRequest(request: VisitorMediaRequest) {
  const { turnMedia, presents = "both" } = request;
  if (turnMedia === "board")
    return { turnMedia, presents, before: request.before, gameId: request.gameId };
  if (turnMedia === "memory")
    return {
      turnMedia,
      presents,
      sessionId: request.sessionId,
      sequence: request.sequence,
      source: request.source,
    };
  if (turnMedia === "review")
    return {
      turnMedia,
      presents,
      gameId: request.gameId,
      actor: request.actor,
      from: request.from,
      until: request.until,
    };
  return {
    turnMedia,
    presents,
    ...(turnMedia === "radio" && request.clip !== undefined && { clip: request.clip }),
  };
}

export function turnDecoder(request: VisitorMediaRequest): (value: unknown) => TurnMediaResult {
  if (request.turnMedia === "preferred") {
    const preferred = fields({ content }, { version, answer, clip });
    // With nothing kept on, the world answers content alone.
    return (value) => ({ version: 1, ...preferred(value) });
  }
  if (request.turnMedia === "available") return fields({ version, available: list(form), content });
  if (
    request.turnMedia === "board" ||
    request.turnMedia === "memory" ||
    request.turnMedia === "review"
  )
    return fields({ version, content });
  const pending = request.turnMedia === "painting" || request.turnMedia === "strip" ? {} : { clip };
  if (request.turnMedia === "radio" && request.clip !== undefined)
    return fields({ version, content }, pending);
  return fields({ version, answer, content }, pending);
}
