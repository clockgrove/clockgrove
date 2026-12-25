import { replayVisitorUse, visitorUseDenial, visitorUseLimit } from "../effects.js";
import type { VisitorFamily } from "../family.js";

export function decideVisitorUse(...args: Parameters<typeof visitorUseLimit>) {
  const [policy, current, visitor] = args;
  const limit = visitorUseLimit(...args);
  if (!limit.ok) return limit;
  const { transition, previous, grade } = limit;
  const denial = visitorUseDenial(policy, current.state, visitor.senses, previous, transition);
  if (denial) return denial;
  return {
    ok: true,
    transition,
    grade,
    state: replayVisitorUse(current.state, transition),
  } as const;
}

declare module "../family.js" {
  interface VisitorFamilies {
    using: true;
  }
}

export const usingFamily: VisitorFamily<"using"> = { id: "using", lengths: { use: 60_000 } };
