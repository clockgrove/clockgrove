type Listed = readonly { readonly id: string }[];

type Scene = {
  readonly exits?: Listed;
  readonly things?: Listed;
  readonly people?: Listed;
  readonly actions: readonly {
    readonly kind: string;
    readonly exit?: string;
    readonly objectId?: string;
    readonly characterId?: string;
  }[];
};

const howTo =
  "Choose a suggestion or look around. Look shows nearby exits, things, people and the actions you can take. Pick one action at a time, using the listed IDs. Look again after each turn to see what changed.";

/** Use only the player's look, never a goal, hint or the outcome of trying a move. */
export function firstMoves(scene: Scene) {
  const { actions, exits, things, people } = scene;
  const ids = (list?: Listed) => new Set(list?.map(({ id }) => id));
  const ways = ids(exits);
  const objects = ids(things);
  const characters = ids(people);
  const suggestions: Scene["actions"][number][] = [];
  let second;
  for (const action of actions) {
    if (
      !(action.kind === "move" && action.exit && ways.has(action.exit)) &&
      !(action.kind === "pickup" && action.objectId && objects.has(action.objectId)) &&
      !(action.kind === "talk" && action.characterId && characters.has(action.characterId))
    )
      continue;
    if (suggestions.some(({ kind }) => kind === action.kind)) second ??= action;
    else suggestions.push(action);
    if (suggestions.length === 3) break;
  }
  if (suggestions.length === 1 && second) suggestions.push(second);
  // In darkness even a single visible target may be too much to assume.
  for (const kind of ["listen", "touch", "wait"]) {
    if (suggestions.length >= 2) break;
    const sense = actions.find((a) => a.kind === kind);
    if (sense) suggestions.push(sense);
  }
  return { howTo, suggestions };
}
