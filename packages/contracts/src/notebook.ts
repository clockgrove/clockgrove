import { decodeSpokenSource, type SpokenSource } from "./reply-sources.js";
import {
  array,
  ContractDecodeError,
  exactKeys,
  freeze,
  literal,
  literalVersion,
  optional,
  record,
  string,
} from "./validation.js";

/** A player's notebook (`docs/protocols/notebook.md`): what they perceived, and who told them what. */
export const NOTEBOOK_SUBJECTS = ["person", "place", "thing"] as const;

/** Someone, somewhere or something an entry is about, by the id and name the player knows it by. */
export interface NotebookSubject {
  readonly kind: (typeof NOTEBOOK_SUBJECTS)[number];
  readonly id: string;
  readonly name: string;
}

export interface NotebookTeller {
  readonly id: string;
  readonly name: string;
  /** Another player, or someone who lives in the world. */
  readonly kind: "visitor" | "inhabitant";
}

/** What a teller gave as their source, aloud: `Bettany Crake told me`. */
export interface NotebookSource extends SpokenSource {
  /** Whoever the teller named as having told them, when the player knows of them. */
  readonly from?: NotebookSubject;
}

interface Noted {
  /** The recorded event it came from, or the command of an act a character answered with a no. */
  readonly eventId: string;
  /** The world's own time, in milliseconds. */
  readonly at: string;
  /** The entry in plain words. */
  readonly text: string;
  readonly about: readonly NotebookSubject[];
  /** Nobody else there could perceive it. */
  readonly private?: true;
}

/** A told thing is only what someone said: nothing here says whether it is true. */
export type NotebookEntry =
  | (Noted & { readonly kind: "perceived"; readonly heard?: true })
  | (Noted & {
      readonly kind: "told";
      readonly by: NotebookTeller;
      /** Their exact words, when the player heard them. */
      readonly said?: string;
      /** Each thing said, with the source given for it. Absent when they gave none. */
      readonly sources?: readonly NotebookSource[];
    });

export interface NotebookPage {
  readonly version: 1;
  /** Oldest first. */
  readonly entries: readonly NotebookEntry[];
  /** There may be entries before these: ask again with it, as it is, as `before`. */
  readonly earlier?: string;
  /** Part of the record this page covers could not be replayed now, so entries, sources or place names may be missing. */
  readonly partial?: true;
}

function subject(value: unknown, path: string): NotebookSubject {
  const input = record(value, path);
  exactKeys(input, ["kind", "id", "name"], [], path);
  return freeze({
    kind: literal(input.kind, NOTEBOOK_SUBJECTS, `${path}.kind`),
    id: string(input.id, `${path}.id`),
    name: string(input.name, `${path}.name`),
  });
}

function teller(value: unknown, path: string): NotebookTeller {
  const input = record(value, path);
  exactKeys(input, ["kind", "id", "name"], [], path);
  return freeze({
    id: string(input.id, `${path}.id`),
    name: string(input.name, `${path}.name`),
    kind: literal(input.kind, ["visitor", "inhabitant"] as const, `${path}.kind`),
  });
}

function sources(value: unknown, path: string): readonly NotebookSource[] {
  return freeze(
    array(value, path, (item, at) => {
      const { from, ...spoken } = record(item, at);
      return freeze({
        ...decodeSpokenSource(spoken, at),
        ...(from !== undefined && { from: subject(from, `${at}.from`) }),
      });
    }),
  );
}

function entry(value: unknown, path: string): NotebookEntry {
  const input = record(value, path);
  const kind = literal(input.kind, ["perceived", "told"] as const, `${path}.kind`);
  const told = kind === "told";
  exactKeys(
    input,
    ["kind", "eventId", "at", "text", "about", ...(told ? ["by"] : [])],
    ["private", ...(told ? ["said", "sources"] : ["heard"])],
    path,
  );
  if (input.private !== undefined && input.private !== true)
    throw new ContractDecodeError(`${path}.private`, "expected true");
  const noted: Noted = {
    eventId: string(input.eventId, `${path}.eventId`),
    at: string(input.at, `${path}.at`),
    text: string(input.text, `${path}.text`),
    about: freeze(array(input.about, `${path}.about`, subject)),
    ...(input.private === true && { private: true }),
  };
  if (!told) {
    if (input.heard !== undefined && input.heard !== true)
      throw new ContractDecodeError(`${path}.heard`, "expected true");
    return freeze({
      kind: "perceived",
      ...noted,
      ...(input.heard === true && { heard: true as const }),
    });
  }
  const said = optional(input, "said", string, path);
  const given = optional(input, "sources", sources, path);
  return freeze({
    kind: "told",
    ...noted,
    by: teller(input.by, `${path}.by`),
    ...(said !== undefined && { said }),
    ...(given !== undefined && { sources: given }),
  });
}

/** Decodes `POST /v1/runtime/visitors/notebook`. */
export function decodeNotebookPage(value: unknown, path = "notebook"): NotebookPage {
  const input = record(value, path);
  exactKeys(input, ["version", "entries"], ["earlier", "partial"], path);
  literalVersion(input.version, 1, `${path}.version`);
  const earlier = optional(input, "earlier", string, path);
  if (input.partial !== undefined && input.partial !== true)
    throw new ContractDecodeError(`${path}.partial`, "expected true");
  return freeze({
    version: 1,
    entries: freeze(array(input.entries, `${path}.entries`, entry)),
    ...(earlier !== undefined && { earlier }),
    ...(input.partial === true && { partial: true }),
  });
}
