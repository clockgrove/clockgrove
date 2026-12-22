import {
  buildWorldPack,
  decodeResource,
  parseVisitorPolicy,
  VISITOR_POLICY_TYPE,
  validateWorldPack,
} from "@clockgrove/world-pack-sdk";
import { type PrivateGameDefinition, seedGenesis } from "../../src/index.js";
import { type CommandSpec, type Options, optionValue } from "../args.js";
import { failed, type Outcome, usage } from "../envelope.js";
import { readableSdkSource, readPackDirectory } from "../pack-source.js";
import { packPorts, ports } from "../ports.js";
import { readingOption } from "../reading.js";
import { checkWinnability, WINNABILITY_POSITION_LIMIT } from "../winnability.js";

export function privateGameCommand(
  run: (definition: PrivateGameDefinition, options: Options) => Outcome | Promise<Outcome>,
  optional: readonly string[] = [],
): CommandSpec {
  return {
    options: ["--pack"],
    optional,
    run: (options) =>
      readingOption("--pack", async () => {
        const directory = optionValue(options, "--pack");
        const source = readableSdkSource(await readPackDirectory(directory));
        const validated = await validateWorldPack(source, packPorts);
        if (!validated.ok) return failed(validated.error);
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
          const seeded = await seedGenesis(
            { artifact: built.value.artifact, source: built.value.source },
            ports,
          );
          if (!seeded.ok) return failed(seeded.error);
          return run(
            {
              state: seeded.value.bundle.state,
              policy: { ...parseVisitorPolicy(policy), spaceDefinitions: validated.value.spaces },
            },
            options,
          );
        }
        return failed({
          code: "MISSING_VISITOR_POLICY",
          path: "manifest.policies",
          message: "A private game needs a visitor policy.",
        });
      }),
  };
}

const privateWinnability = privateGameCommand(
  (definition, options) => checkWinnability(definition, "fixed", positionLimit(options)),
  ["--max-positions"],
);

function positionLimit(options: Options) {
  const value = options["--max-positions"];
  if (value === undefined) return WINNABILITY_POSITION_LIMIT;
  return Number(value);
}

export const winnability: CommandSpec = {
  ...privateWinnability,
  run: (options) => {
    const value = options["--max-positions"];
    if (value !== undefined && (!/^[0-9]+$/.test(value) || !isPositiveSafe(Number(value))))
      return Promise.resolve(
        usage("MALFORMED_VALUE", "--max-positions", "the value must be a positive whole number"),
      );
    return privateWinnability.run(options);
  },
};

function isPositiveSafe(value: number) {
  return Number.isSafeInteger(value) && value > 0;
}
