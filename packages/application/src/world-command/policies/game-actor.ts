// visit-after: ownership
import type { VisitPolicy } from "../visit-rule.js";

const gameActor: VisitPolicy = (policy, { state, actor }) =>
  state.games?.open.some((game) => game.sides || game.assignments)
    ? { ...policy, gameActor: actor }
    : policy;
export default gameActor;
