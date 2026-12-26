import { guestFamilies, inOrder } from "./listed-families.js";
import type { Fields } from "./schema.js";

const lookActions = inOrder(
  guestFamilies.flatMap(({ id, look }) =>
    (look?.actions ?? []).map((actions) => [id, actions] as const),
  ),
);

/** The acts open by what a look saw; by nothing seen, those that name nothing a look shows. */
export const lookActs = (seen: Fields): readonly Fields[] =>
  lookActions
    .filter(([, { watching }]) => watching || seen.watching !== true)
    .flatMap(([, { actions }]) => actions(seen));
