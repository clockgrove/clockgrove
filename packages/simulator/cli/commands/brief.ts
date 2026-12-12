import { Ajv, type ErrorObject } from "ajv";
import { parseDocument } from "yaml";
import schema from "../../schemas/world-brief.schema.json" with { type: "json" };
import { type CommandSpec, optionValue } from "../args.js";
import { failed, type Refusal, succeed, unreadable } from "../envelope.js";
import { readBytes } from "../input.js";
import { readingOption } from "../reading.js";

interface Brief {
  view: { dimension: "2d" | "3d"; size?: number[] };
  player: { id: string };
  actors: { id?: string }[];
  landmarks: { id?: string; at?: number[] }[];
  path: { reaches: string[] };
  quest: { wakes: string[]; cues: string[] }[];
}

type NamedBrief = Omit<Brief, "actors" | "landmarks"> & {
  actors: { id: string }[];
  landmarks: { id: string; at?: number[] }[];
};

const validate = new Ajv({ allErrors: true, useDefaults: true }).compile<Brief>(schema);

function fieldPath(error: ErrorObject): string {
  const parts = error.instancePath
    .split("/")
    .slice(1)
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (error.keyword === "required") parts.push(String(error.params.missingProperty));
  if (error.keyword === "additionalProperties") parts.push(String(error.params.additionalProperty));
  return (
    parts.reduce(
      (path, part) => (/^\d+$/.test(part) ? `${path}[${part}]` : path ? `${path}.${part}` : part),
      "",
    ) || "$"
  );
}

function references(brief: NamedBrief): Refusal[] {
  const errors: Refusal[] = [];
  const seen = new Set([brief.player.id]);
  const actors = new Set(brief.actors.map((actor) => actor.id));
  const landmarks = new Set(brief.landmarks.map((landmark) => landmark.id));
  for (const name of ["actors", "landmarks"] as const) {
    for (const [index, entry] of brief[name].entries()) {
      if (seen.has(entry.id))
        errors.push({
          code: "BRIEF_DUPLICATE_ID",
          path: `${name}[${index}].id`,
          message: `duplicate id: ${entry.id}`,
        });
      seen.add(entry.id);
    }
  }
  const check = (ids: string[], declared: Set<string>, path: string, kind: string) => {
    for (const [index, id] of ids.entries()) {
      if (!declared.has(id))
        errors.push({
          code: "BRIEF_UNKNOWN_REFERENCE",
          path: `${path}[${index}]`,
          message: `unknown ${kind} id: ${id}`,
        });
    }
  };
  check(brief.path.reaches, landmarks, "path.reaches", "landmark");
  for (const [index, quest] of brief.quest.entries()) {
    check(quest.wakes, actors, `quest[${index}].wakes`, "actor");
    check(quest.cues, landmarks, `quest[${index}].cues`, "landmark");
  }
  return errors;
}

const check: CommandSpec = {
  options: ["--brief"],
  run: (options) =>
    readingOption("--brief", async () => {
      const bytes = await readBytes(optionValue(options, "--brief"));
      let brief: unknown;
      try {
        const document = parseDocument(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        if (document.errors.length)
          return unreadable(
            "NOT_WORLD_BRIEF_YAML",
            "--brief",
            document.errors.map((error) => error.message).join("; "),
          );
        brief = document.toJS();
      } catch (error) {
        return unreadable(
          "NOT_WORLD_BRIEF_YAML",
          "--brief",
          error instanceof Error ? error.message : "invalid YAML",
        );
      }
      // Ajv applies property defaults after conditional subschemas; recheck the effective target.
      if (!validate(brief) || !validate(brief)) {
        const errors = (validate.errors ?? []).map((error) => ({
          code: "BRIEF_SCHEMA",
          path: fieldPath(error),
          message: error.message ?? "invalid field",
        }));
        return failed(errors[0] ?? null, { errors });
      }
      const named: NamedBrief = {
        ...brief,
        actors: brief.actors.map((actor, index) => ({
          ...actor,
          id: actor.id ?? `actor-${index + 1}`,
        })),
        landmarks: brief.landmarks.map((landmark, index) => ({
          ...landmark,
          id: landmark.id ?? `landmark-${index + 1}`,
        })),
      };
      const errors = references(named);
      if (errors.length) return failed(errors[0] ?? null, { errors });
      const dimensions = brief.view.dimension === "2d" ? 2 : 3;
      named.view.size ??= Array<number>(dimensions).fill(100);
      for (const landmark of named.landmarks) landmark.at ??= Array<number>(dimensions).fill(0);
      return succeed({ brief: named });
    }),
};

export const BRIEF_COMMANDS: ReadonlyMap<string, CommandSpec> = new Map([["brief check", check]]);
