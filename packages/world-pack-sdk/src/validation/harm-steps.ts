import type { PolicyReading } from "../declaration.js";
import { fail } from "../errors.js";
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
  if (!policy.livingOnly || !policy.game?.harm)
    fail(code, path, "harm steps require livingOnly and game.harm");
  const row = exact(value, [], [...causes, "battles", "residents"], path, code);
  const steps: Partial<Record<Cause, number>> = {};
  for (const cause of causes)
    if (Object.hasOwn(row, cause)) steps[cause] = healthLoss(row[cause], path + "." + cause);

  const seen = new Set<string>();
  const battles = Object.hasOwn(row, "battles")
    ? list(row.battles, path + ".battles").map((item, i) => {
        const at = `${path}.battles[${i}]`;
        const battle = exact(item, ["gameId", "loss"], [], at, code);
        const gameId = unique(battle.gameId, at + ".gameId", seen);
        if (!policy.games?.some((game) => game.id === gameId))
          fail(code, at + ".gameId", "expected a declared living game");
        return { gameId, loss: healthLoss(battle.loss, at + ".loss") };
      })
    : undefined;
  if (battles?.length === 0) fail(code, path + ".battles", "expected at least one battle");
  if (!battles && !Object.keys(steps).length) fail(code, path, "expected at least one harm step");
  return {
    ...steps,
    ...(battles && { battles }),
    ...(Object.hasOwn(row, "residents") && { residents: flag(row.residents, path + ".residents") }),
  };
}
