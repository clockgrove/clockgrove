import { VISITOR_REFEREE_ANSWER, visitorRefereeOffer, type z } from "@clockgrove/model-gateway";
import { OUTPUT } from "../src/actor-model.js";
import { AUTHORING_COMPILER_OUTPUT } from "../src/authoring-compiler.js";
import {
  CONSOLIDATION_GUIDE_OR_SUMMARY_OUTPUT,
  CONSOLIDATION_GUIDE_OUTPUT,
  CONSOLIDATION_SUMMARY_OUTPUT,
} from "../src/consolidation.js";
import { GRAPH_CONTRADICTION_OUTPUT, GRAPH_EXTRACTION_OUTPUT } from "../src/graph-extraction.js";
import { QUALIFICATION_DEMO_OUTPUT } from "../src/qualification-demo.js";
import { wordsAnswer } from "../src/visitor-referee.js";

/** Every schema the runtime sends to a model through `generateObject`. */
export const STRUCTURED_OUTPUTS: Readonly<Record<string, z.ZodType>> = {
  "actor reply (Talk and rerun)": OUTPUT,
  "authoring compiler": AUTHORING_COMPILER_OUTPUT,
  "graph extraction": GRAPH_EXTRACTION_OUTPUT,
  "graph contradictions": GRAPH_CONTRADICTION_OUTPUT,
  "consolidation field guide": CONSOLIDATION_GUIDE_OUTPUT,
  "consolidation summary": CONSOLIDATION_SUMMARY_OUTPUT,
  "consolidation guide or summary": CONSOLIDATION_GUIDE_OR_SUMMARY_OUTPUT,
  "qualification demo": QUALIFICATION_DEMO_OUTPUT,
  "visitor referee": VISITOR_REFEREE_ANSWER,
  "visitor referee with offers": visitorRefereeOffer([
    { kind: "found", thing: "thing-key" },
    { kind: "mark", grade: 2 },
    { kind: "kill" },
  ]),
  "visitor referee without offers": visitorRefereeOffer([]),
  "visitor referee in a player's own words": wordsAnswer(["q"]),
};

/** The paths in a JSON schema that Anthropic's structured outputs refuse with HTTP 400: a
 * subschema that names no type (the empty schema `{}` and `oneOf` among them) and an open object. */
export function openSchemaPaths(schema: unknown, path = "$"): string[] {
  const node = schema as Record<string, unknown>;
  const open: string[] = [];
  if (!["type", "anyOf", "enum", "const", "$ref"].some((key) => key in node)) open.push(path);
  if (node.type === "object" && node.additionalProperties !== false) open.push(path);
  for (const [name, child] of Object.entries((node.properties ?? {}) as object))
    open.push(...openSchemaPaths(child, `${path}.${name}`));
  if (node.items !== undefined) open.push(...openSchemaPaths(node.items, `${path}[]`));
  for (const key of ["anyOf", "allOf", "prefixItems"])
    for (const [index, child] of ((node[key] ?? []) as unknown[]).entries())
      open.push(...openSchemaPaths(child, `${path}.${key}[${index}]`));
  for (const [name, child] of Object.entries((node.$defs ?? {}) as object))
    open.push(...openSchemaPaths(child, `${path}.$defs.${name}`));
  return open;
}
