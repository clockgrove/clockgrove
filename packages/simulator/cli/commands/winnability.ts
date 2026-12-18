import { join } from "node:path";
import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  VISITOR_POLICY_TYPE,
  validateWorldPack,
  WorldPackError,
} from "@clockgrove/world-pack-sdk";
import { Ajv } from "ajv";
import { type PrivateGameDefinition, seedGenesis } from "../../src/index.js";
import { type CommandSpec, optionValue } from "../args.js";
import { failed, type Outcome } from "../envelope.js";
import { readBytes } from "../input.js";
import { readableSdkSource, readPackDirectory } from "../pack-source.js";
import { packPorts, ports } from "../ports.js";
import { readingOption } from "../reading.js";
import { checkWinnability } from "../winnability.js";

const id = { type: "string", minLength: 1 };
function record(properties: Record<string, unknown>, required = Object.keys(properties)) {
  return { type: "object", properties, required, additionalProperties: false };
}
const fact = {
  oneOf: [
    record({ kind: { const: "moved" }, spaceId: id }),
    record({ kind: { enum: ["pickup", "drop"] }, objectId: id }),
    record({
      kind: { const: "use" },
      use: { enum: ["strike", "pry", "open", "consume"] },
      targetId: id,
    }),
  ],
};
type Rules = Pick<PrivateGameDefinition, "points"> & {
  win: NonNullable<PrivateGameDefinition["win"]>;
};
const valid = new Ajv().compile<Rules>(
  record(
    {
      points: { type: "array", items: record({ id, when: fact }) },
      win: { oneOf: [fact, record({ points: { type: "array", minItems: 1, items: id } })] },
    },
    ["win"],
  ),
);

export async function readRules(directory: string) {
  const bytes = await readBytes(join(directory, "game.json"));
  try {
    const rules = decodeResource(bytes, "game.json");
    if (!valid(rules)) return null;
    const ids = new Set(rules.points?.map(({ id }) => id));
    if (ids.size !== (rules.points?.length ?? 0)) return null;
    if ("points" in rules.win && rules.win.points.some((id) => !ids.has(id))) return null;
    return rules;
  } catch (error) {
    if (error instanceof WorldPackError) return null;
    throw error;
  }
}

export function privateGameCommand(
  run: (definition: PrivateGameDefinition & Rules) => Outcome | Promise<Outcome>,
): CommandSpec {
  return {
    options: ["--pack"],
    run: (options) =>
      readingOption("--pack", async () => {
        const directory = optionValue(options, "--pack");
        const source = readableSdkSource(await readPackDirectory(directory));
        const validated = await validateWorldPack(source, packPorts);
        if (!validated.ok) return failed(validated.error);
        const rules = await readRules(directory);
        if (!rules)
          return failed({
            code: "INVALID_GAME",
            path: "game.json",
            message: "Expected a winning event or declared point ids and unique point definitions.",
          });
        for (const { path } of validated.value.policies) {
          const policy = decodeResource(source.resources[path]!, path);
          if (
            !policy ||
            typeof policy !== "object" ||
            !("type" in policy) ||
            policy.type !== VISITOR_POLICY_TYPE
          )
            continue;
          const built = await buildWorldPack(source, packPorts);
          if (!built.ok) return failed(built.error);
          const seeded = await seedGenesis({ artifact: built.value.artifact, source }, ports);
          if (!seeded.ok) return failed(seeded.error);
          return run({
            ...rules,
            state: seeded.value.bundle.state,
            policy: { ...parseVisitorPolicy(policy), spaceDefinitions: validated.value.spaces },
          });
        }
        return failed({
          code: "MISSING_VISITOR_POLICY",
          path: "manifest.policies",
          message: "A private game needs a visitor policy.",
        });
      }),
  };
}

export const winnability = privateGameCommand(checkWinnability);
