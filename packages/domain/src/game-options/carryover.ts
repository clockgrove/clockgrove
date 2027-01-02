import type { GameOption } from "../game-option.js";

declare module "./lifecycle.js" {
  interface GameEnding {
    /** Optional player writing for later worlds born from the same pack. */
    readonly carryover?: {
      readonly kind: "writing";
      /** Visitor space where the writing appears. */
      readonly space: string;
      /** Unicode code points per writing. */
      readonly maxLength: number;
      /** Most recent writings from this ending to show at birth. */
      readonly keep: number;
    };
  }
}

export const option: GameOption = {
  keys: [],
  ending: {
    key: "carryover",
    read(value, at, { record, oneOf, space, whole }) {
      const fields = record(value, at, ["kind", "space", "maxLength", "keep"]);
      // Match visitor.write's limits for reading the writings together in a perception.
      return {
        carryover: {
          kind: oneOf(fields.kind, `${at}.kind`, ["writing"]),
          space: space(fields.space, `${at}.space`),
          maxLength: whole(fields.maxLength, `${at}.maxLength`, 1, 280),
          keep: whole(fields.keep, `${at}.keep`, 1, 5),
        },
      };
    },
  },
};
