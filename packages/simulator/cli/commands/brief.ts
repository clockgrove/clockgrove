import { distanceFloor } from "@clockgrove/domain";
import { Ajv, type ErrorObject } from "ajv";
import { parseDocument, visit } from "yaml";
import schema from "../../schemas/world-brief.schema.json" with { type: "json" };
import { type CommandSpec, optionValue } from "../args.js";
import { BRIEF_DECISION_INTERVAL_MS } from "../brief-pack.js";
import { failed, type Refusal, succeed, unreadable } from "../envelope.js";
import { readBytes } from "../input.js";
import { readingOption } from "../reading.js";

export interface Brief {
  format: "world-brief/1";
  name: string;
  pitch: string;
  view: {
    dimension: "2d" | "3d";
    size?: number[];
    camera: "auto" | "overhead" | "angled" | "isometric" | "side-on";
  };
  player: { id: string; sentence: string; sheet: string };
  actors: { id?: string; sentence: string; personality: string }[];
  landmarks: { id?: string; sentence: string; at?: number[]; roles: string[] }[];
  path: { sentence: string; reaches: string[] };
  quest: { when: string; wakes: string[]; cues: string[] }[];
  confrontations?: {
    id: string;
    kind: "duel" | "standoff" | "chase";
    resident: string;
    at: string;
    trigger: { kind: "interact" };
    tell: string;
    outcomes: {
      win: { playerTo: string; residentTo: string; memory: string };
      lose: { playerTo: string; residentTo: string; memory: string };
    };
  }[];
  sound: string;
}

export type NamedBrief = Omit<Brief, "actors" | "landmarks"> & {
  actors: (Brief["actors"][number] & { id: string })[];
  landmarks: (Brief["landmarks"][number] & { id: string })[];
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

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactInteger(source: string): boolean {
  const decimal = /^[-+]?(\d*)(?:\.(\d*))?(?:e([-+]?\d+))?$/i.exec(source);
  if (!decimal) return true;
  const digits = `${decimal[1]}${decimal[2] ?? ""}`;
  const significant = digits.replace(/0+$/, "");
  return (
    significant.length === 0 ||
    (decimal[2]?.length ?? 0) - Number(decimal[3] ?? 0) <= digits.length - significant.length
  );
}

function isolated(value: unknown, ancestors = new Set<object>()): unknown {
  if (typeof value === "number" && Object.is(value, -0)) return 0;
  if (typeof value !== "object" || value === null) return value;
  if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype)
    throw new TypeError("unsupported YAML object type cannot represent a world brief");
  if (ancestors.has(value))
    throw new TypeError("cyclic YAML aliases cannot represent a world brief");
  ancestors.add(value);
  const result = Array.isArray(value)
    ? value.map((entry) => isolated(entry, ancestors))
    : Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, isolated(entry, ancestors)]),
      );
  ancestors.delete(value);
  return result;
}

function references(brief: unknown): Refusal[] {
  const errors: Refusal[] = [];
  if (!object(brief)) return errors;
  const seen = new Set<string>();
  const declared = (name: "actors" | "landmarks", prefix: string) => {
    const ids = new Set<string>();
    const entries = brief[name];
    if (!Array.isArray(entries)) return ids;
    for (const [index, entry] of entries.entries()) {
      if (!object(entry)) continue;
      const id = entry.id === undefined ? `${prefix}-${index + 1}` : entry.id;
      if (typeof id !== "string" || !id.length) continue;
      if (seen.has(id))
        errors.push({
          code: "BRIEF_DUPLICATE_ID",
          path: `${name}[${index}].id`,
          message: `duplicate id: ${id}`,
        });
      seen.add(id);
      ids.add(id);
    }
    return ids;
  };
  const actors = declared("actors", "actor");
  const landmarks = declared("landmarks", "landmark");
  const check = (ids: unknown, declaredIds: Set<string>, path: string, kind: string) => {
    if (!Array.isArray(ids)) return;
    for (const [index, id] of ids.entries()) {
      if (typeof id === "string" && id.length && !declaredIds.has(id))
        errors.push({
          code: "BRIEF_UNKNOWN_REFERENCE",
          path: `${path}[${index}]`,
          message: `unknown ${kind} id: ${id}`,
        });
    }
  };
  if (object(brief.path)) check(brief.path.reaches, landmarks, "path.reaches", "landmark");
  if (Array.isArray(brief.quest))
    for (const [index, quest] of brief.quest.entries()) {
      if (!object(quest)) continue;
      check(quest.wakes, actors, `quest[${index}].wakes`, "actor");
      check(quest.cues, landmarks, `quest[${index}].cues`, "landmark");
    }
  if (Array.isArray(brief.confrontations)) {
    const ids = new Set<string>();
    const reference = (id: unknown, declaredIds: Set<string>, path: string, kind: string) => {
      if (typeof id === "string" && id.length && !declaredIds.has(id))
        errors.push({
          code: "BRIEF_UNKNOWN_REFERENCE",
          path,
          message: `unknown ${kind} id: ${id}`,
        });
    };
    for (const [index, confrontation] of brief.confrontations.entries()) {
      if (!object(confrontation)) continue;
      const path = `confrontations[${index}]`;
      if (typeof confrontation.id === "string" && confrontation.id.length) {
        if (ids.has(confrontation.id))
          errors.push({
            code: "BRIEF_DUPLICATE_ID",
            path: `${path}.id`,
            message: `duplicate id: ${confrontation.id}`,
          });
        ids.add(confrontation.id);
      }
      reference(confrontation.resident, actors, `${path}.resident`, "actor");
      reference(confrontation.at, landmarks, `${path}.at`, "landmark");
      if (!object(confrontation.outcomes)) continue;
      for (const name of ["win", "lose"]) {
        const outcome = confrontation.outcomes[name];
        if (!object(outcome)) continue;
        for (const field of ["playerTo", "residentTo"])
          reference(outcome[field], landmarks, `${path}.outcomes.${name}.${field}`, "landmark");
      }
    }
  }
  return errors;
}

export const checkBrief: CommandSpec = {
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
        // Preserve fractional source values that IEEE-754 would round to integers.
        visit(document, {
          Scalar: (_key, node) => {
            if (typeof node.value === "number" && node.source && !exactInteger(node.source))
              node.value = Number.NaN;
          },
        });
        // Expand aliases before mutable defaults; toJS retains its alias limit.
        brief = isolated(document.toJS());
      } catch (error) {
        return unreadable(
          "NOT_WORLD_BRIEF_YAML",
          "--brief",
          error instanceof Error ? error.message : "invalid YAML",
        );
      }
      // Ajv applies property defaults after conditional subschemas; recheck the effective target.
      validate(brief);
      const referenceErrors = references(brief);
      if (!validate(brief)) {
        const errors: Refusal[] = (validate.errors ?? [])
          .filter((error) => !(error.instancePath === "/target" && error.keyword === "if"))
          .map((error) => ({
            code: "BRIEF_SCHEMA",
            path: fieldPath(error),
            message:
              error.instancePath === "/target/world" && error.keyword === "not"
                ? "in-page hosting is incompatible with the unity engine"
                : (error.message ?? "invalid field"),
          }));
        errors.push(...referenceErrors);
        return failed(errors[0] ?? null, { errors });
      }
      if (referenceErrors.length)
        return failed(referenceErrors[0] ?? null, { errors: referenceErrors });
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
      const dimensions = brief.view.dimension === "2d" ? 2 : 3;
      named.view.size ??= Array<number>(dimensions).fill(100);
      for (const landmark of named.landmarks) landmark.at ??= Array<number>(dimensions).fill(0);
      const places = [{ id: "origin", at: Array<bigint>(dimensions).fill(0n) }];
      const destinations = new Set<string>();
      for (const [index, encounter] of (named.confrontations ?? []).entries()) {
        const references: readonly (readonly [string, string])[] = [
          [encounter.at, `confrontations[${index}].at`],
          ...(["win", "lose"] as const).flatMap((outcome) =>
            (["playerTo", "residentTo"] as const).map(
              (field) =>
                [
                  encounter.outcomes[outcome][field],
                  `confrontations[${index}].outcomes.${outcome}.${field}`,
                ] as const,
            ),
          ),
        ];
        for (const [id, path] of references) {
          if (destinations.has(id)) continue;
          destinations.add(id);
          const landmark = named.landmarks.find((place) => place.id === id)!;
          const at = landmark.at!.map(BigInt);
          // At the generated travel speed (1000 units/s), units equal elapsed milliseconds.
          const unreachable = places.find(
            (place) => distanceFloor(place.at, at) > BRIEF_DECISION_INTERVAL_MS,
          );
          if (unreachable) {
            const refusal = {
              code: "BRIEF_CONFRONTATION_DISTANCE",
              path,
              message: `confrontation travel from ${unreachable.id} to ${id} exceeds ${BRIEF_DECISION_INTERVAL_MS} units (one decision interval at 1000 units/second)`,
            };
            return failed(refusal, { errors: [refusal] });
          }
          places.push({ id, at });
        }
      }
      if (named.view.camera === "side-on") {
        const errors: Refusal[] = [];
        if (named.view.dimension !== "2d")
          errors.push({
            code: "BRIEF_VIEW_DIMENSION",
            path: "view.dimension",
            message: "side-on requires a 2d view",
          });
        for (const [index, landmark] of named.landmarks.entries()) {
          if (landmark.at![1] !== 0)
            errors.push({
              code: "BRIEF_OFF_GROUND",
              path: `landmarks[${index}].at`,
              message: `landmark ${landmark.id} must stand on the side-on ground line y=0`,
            });
          if (landmark.at![0]! < 0 || landmark.at![0]! + 1 > named.view.size![0]!)
            errors.push({
              code: "BRIEF_OUT_OF_BOUNDS",
              path: `landmarks[${index}].at`,
              message: `landmark ${landmark.id} and its one-unit collider must fit within the side-on width`,
            });
        }
        if (errors.length) return failed(errors[0] ?? null, { errors });
      }
      return succeed({ brief: named });
    }),
};

export const BRIEF_COMMANDS: ReadonlyMap<string, CommandSpec> = new Map([
  ["brief check", checkBrief],
]);
