import type { StandingInstruction } from "@clockgrove/domain";
import { actsOf, type LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    standing: true;
  }
  interface LookFields {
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
      show({ sight: { act } }) {
        if (!act) return {};
        return {
          standing:
            "instruction" in act
              ? { private: true, instruction: act.instruction }
              : { private: true, ended: act.ended },
        };
      },
    },
  ],
};
