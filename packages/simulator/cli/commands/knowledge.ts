import type { StancesPolicy } from "@clockgrove/domain";
import {
  decodeResource,
  parseVisitorPolicy,
  VISITOR_POLICY_TYPE,
  validateWorldPack,
  WorldPackError,
} from "@clockgrove/world-pack-sdk";
import { type CommandSpec, optionValue } from "../args.js";
import { failed, succeed, usage } from "../envelope.js";
import { readBytes } from "../input.js";
import { checkKnowledge, type Evidence } from "../knowledge.js";
import { readableSdkSource, readPackDirectory } from "../pack-source.js";
import { packPorts } from "../ports.js";
import { readingOption } from "../reading.js";

function invalid(message: string): never {
  throw new WorldPackError("INVALID_EVIDENCE", "--evidence", message);
}
function names(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((id) => typeof id === "string" && id.trim().length > 0)
  );
}

function readEvidence(value: unknown, policy: StancesPolicy): Evidence {
  if (
    !value ||
    typeof value !== "object" ||
    !("game" in value) ||
    typeof value.game !== "string" ||
    !("goals" in value) ||
    !names(value.goals) ||
    !("traces" in value) ||
    !names(value.traces) ||
    !("rules" in value) ||
    !Array.isArray(value.rules) ||
    Object.keys(value).length !== 4
  )
    invalid("Expected game, goals, traces and rules.");
  const leaves = new Set(
    policy.subjects.flatMap((subject) =>
      subject.facts.flatMap((fact) => fact.claims.map((c) => c.id)),
    ),
  );
  for (const id of value.traces) {
    if (leaves.has(id)) invalid("Repeated evidence id: " + id);
    leaves.add(id);
  }
  const rules: Evidence["rules"] = new Map();
  for (const row of value.rules) {
    if (!names(row) || row.length < 2)
      invalid("Each rule needs a conclusion and at least one premise.");
    const result = row[0]!;
    if (leaves.has(result)) invalid("A rule cannot redefine evidence: " + result);
    const alternatives = rules.get(result) ?? [];
    alternatives.push(row.slice(1));
    rules.set(result, alternatives);
  }
  function known(id: string) {
    if (!leaves.has(id) && !rules.has(id)) invalid("Unknown evidence or deduction: " + id);
  }
  value.goals.forEach(known);
  for (const alternatives of rules.values()) for (const terms of alternatives) terms.forEach(known);
  return { game: value.game, goals: value.goals, traces: value.traces, rules };
}

export const knowledge: CommandSpec = {
  options: ["--pack", "--evidence"],
  optional: ["--max-steps"],
  run: (options) =>
    readingOption("--pack", async () => {
      // Allow thousands of small proofs but cap exponential expansion on an unattended author run.
      const raw = options["--max-steps"] ?? "10000";
      const limit = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(limit) || limit < 1)
        return usage("MALFORMED_VALUE", "--max-steps", "expected a positive whole number");
      const source = readableSdkSource(await readPackDirectory(optionValue(options, "--pack")));
      const pack = await validateWorldPack(source, packPorts);
      if (!pack.ok) return failed(pack.error);
      const policy = pack.value.behaviorPolicy?.stances ?? {
        schemaVersion: 1 as const,
        subjects: [],
        characters: [],
      };
      return readingOption("--evidence", async () => {
        try {
          const input = decodeResource(
            await readBytes(optionValue(options, "--evidence")),
            "--evidence",
          );
          const evidence = readEvidence(input, policy);
          for (const { path } of pack.value.policies) {
            const doc = decodeResource(source.resources[path]!, path);
            if (
              !doc ||
              typeof doc !== "object" ||
              !("type" in doc) ||
              doc.type !== VISITOR_POLICY_TYPE
            )
              continue;
            const question = parseVisitorPolicy(doc).games?.find(
              (game) => game.id === evidence.game,
            )?.question;
            if (!question || question.length !== evidence.goals.length)
              invalid("Expected one goal per claim of a declared game question.");
            return succeed(checkKnowledge(question, policy, evidence, limit));
          }
          return invalid("Expected a visitor policy with a game question.");
        } catch (error) {
          if (error instanceof WorldPackError) return failed(error);
          throw error;
        }
      });
    }),
};
