// package-export: *

/**
 * The names the engine works out for what it makes itself: an amount (`madeAmountId`), what a player
 * brought (`broughtObjectId`), a child (`lifecycleChildId`), a piece of a broken thing (`piecesOf`), and
 * the graph's own nodes.
 */
const ENGINE_NAMES = [
  /^amount\..+\.[0-9a-f]{16}$/u,
  /^brought\.[0-9a-f]{32}$/u,
  /^child_[0-9a-f]{16}$/u,
  /\.(?:heap|piece-\d+)$/u,
  /^(?:source|claim|evidence|household):/u,
];

/**
 * Whether the engine gives names of this form. In a world of many places no command may: what the engine
 * makes is not in the graph, so nobody could tell that another place has a thing of that name.
 */
export function isEngineName(id: string): boolean {
  return ENGINE_NAMES.some((form) => form.test(id));
}
