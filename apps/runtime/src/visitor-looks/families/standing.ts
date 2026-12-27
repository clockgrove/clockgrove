import type { StandingInstruction } from "@clockgrove/domain";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    standing: true;
  }
  interface LookFields {
    readonly workActs: readonly string[];
    readonly standing: { readonly private: true } & (
      | { readonly instruction: StandingInstruction }
      | { readonly ended: string }
    );
  }
}

export const standingLookFamily: LookFamily<"standing"> = {
  id: "standing",
  acts: () => actsOf("stand"),
  looks: [
    {
      order: 75,
      show({ sight: { act, policy } }) {
        const work = policy.workActs?.length ? { workActs: policy.workActs } : {};
        if (!act) return work;
        return {
          ...work,
          standing:
            "instruction" in act
              ? { private: true, instruction: act.instruction }
              : { private: true, ended: act.ended },
        };
      },
    },
  ],
};
