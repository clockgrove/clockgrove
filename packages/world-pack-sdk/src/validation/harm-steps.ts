import type { PolicyReading } from "../declaration.js";
import { fail, knownIds, readEach, readTogether } from "../errors.js";
import { flag, list, unique } from "./policy-fields.js";
import { exact, nonNegativeInteger } from "./shape.js";

const causes = ["blow", "fall", "collapse", "deepWater"] as const;
type Cause = (typeof causes)[number];

/** Health lost per incident. An omitted cause gives no permission to hurt a body. */
export type HarmSteps = Readonly<Partial<Record<Cause, number>>> & {
  readonly battles?: readonly { readonly gameId: string; readonly loss: number }[];
  readonly residents?: boolean;
};

const code = "INVALID_POLICY";

function healthLoss(value: unknown, path: string) {
  const loss = nonNegativeInteger(value, path, code);
  // The same full health as a newly placed player or a wake without setback cost.
  if (loss < 1 || loss > 10000) fail(code, path, "expected 1 to 10000 health points");
  return loss;
}

export function readHarmSteps(value: unknown, path: string, { policy }: PolicyReading): HarmSteps {
  if (!policy.livingOnly || !policy.harm)
    fail(code, path, "harm steps require livingOnly and harm");
  return readTogether<HarmSteps>((attempt, report) => {
    const row = exact(value, [], [...causes, "battles", "residents"], path, code, report);
    const steps: Partial<Record<Cause, number>> = {};
    for (const cause of causes) {
      if (!Object.hasOwn(row, cause)) continue;
      const loss = attempt(() => healthLoss(row[cause], path + "." + cause));
      if (loss !== undefined) steps[cause] = loss;
    }
    const games = knownIds(policy, "games", policy.games);
    const seen = new Set<string>();
    const readBattle = (item: unknown, i: number) =>
      readTogether<{ gameId: string; loss: number }>((attempt, report) => {
        const at = `${path}.battles[${i}]`;
        const battle = exact(item, ["gameId", "loss"], [], at, code, report);
        const gameId = attempt(() => unique(battle.gameId, at + ".gameId", seen));
        if (gameId !== undefined && !games.has(gameId))
          report(code, at + ".gameId", "expected a declared living game");
        return { gameId, loss: attempt(() => healthLoss(battle.loss, at + ".loss")) };
      });
    const battles = Object.hasOwn(row, "battles")
      ? attempt(() => readEach(list(row.battles, path + ".battles"), readBattle))
      : undefined;
    if (battles?.length === 0) report(code, path + ".battles", "expected at least one battle");
    if (![...causes, "battles"].some((key) => Object.hasOwn(row, key)))
      report(code, path, "expected at least one harm step");
    const residents = Object.hasOwn(row, "residents")
      ? attempt(() => flag(row.residents, path + ".residents"))
      : undefined;
    return {
      ...steps,
      ...(battles && { battles }),
      ...(residents !== undefined && { residents }),
    };
  });
}
