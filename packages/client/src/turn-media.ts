import {
  type ClientPresents,
  ContractDecodeError,
  literalVersion,
  record,
  type SoundCue,
  string,
} from "@clockgrove/contracts/client";
import { choice, type Decode, fieldsAt, list } from "./decode.js";
import type { PrivateGameAnswer } from "./private-games.js";

const form = choice("pictures", "painting", "strip", "sound", "radio");
export type TurnMediaForm = ReturnType<typeof form>;
export type TurnMediaRequest = { readonly presents?: ClientPresents } & (
  | { readonly turnMedia: "radio"; readonly clip?: string }
  | { readonly turnMedia: Exclude<TurnMediaForm, "radio"> | "available" | "both" }
);

const fields = fieldsAt("turn");
const words = fields({ type: choice("text"), text: string });
const image = fields({
  type: choice("image"),
  mimeType: choice("image/png", "image/jpeg", "image/webp"),
  data: string,
});
const audio = fields({ type: choice("audio"), mimeType: choice("audio/mpeg"), data: string });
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
function clip(value: unknown, path: string) {
  const id = string(value, path);
  if (!/^[0-9a-f]{64}$/u.test(id)) throw new ContractDecodeError(path, "expected a radio id");
  return id;
}

export interface TurnMediaResult {
  readonly version: 1;
  readonly content: readonly ReturnType<typeof part>[];
  readonly available?: readonly TurnMediaForm[];
  readonly answer?: PrivateGameAnswer;
  readonly clip?: string;
}

/** Select only presentation fields, even when a caller supplies a wider object. */
export function turnRequest(request: TurnMediaRequest) {
  const { turnMedia, presents = "both" } = request;
  return {
    turnMedia,
    presents,
    ...(turnMedia === "radio" && request.clip !== undefined && { clip: request.clip }),
  };
}

export function turnDecoder(
  request: TurnMediaRequest,
  answer: Decode<PrivateGameAnswer>,
): (value: unknown) => TurnMediaResult {
  if (request.turnMedia === "available") return fields({ version, available: list(form), content });
  const pending = request.turnMedia === "radio" ? { clip } : {};
  if (request.turnMedia === "radio" && request.clip !== undefined)
    return fields({ version, content }, pending);
  return fields({ version, answer, content }, pending);
}

export function memoryWords(witness: string, cue: SoundCue) {
  return `${witness}’s memory of ${cue.effect}${cue.distance > 0 ? ", faintly" : ""}${cue.bearing ? `, from ${cue.bearing}` : ""}.`;
}
