import { readAskedUndo } from "@clockgrove/persistence";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    undoing: true;
  }
  interface LookFields {
    /** Someone asks to take back what has been done since their last act (`docs/protocols/undo.md`). */
    undo: {
      readonly undoId: string;
      /** Left out when the act was orders of a sealed round: nobody learns who gave any. */
      readonly askedBy?: string;
      /** Whether it waits for this player's yes. */
      readonly needsYou: boolean;
      readonly saved?: true;
    };
  }
}

export const undoingLookFamily: LookFamily<"undoing"> = {
  id: "undoing",
  looks: [
    {
      order: 900,
      async show({ client, authorization, visitor, person }) {
        const asked = await readAskedUndo(client, authorization, visitor);
        if (!asked) return {};
        const { undoId, askedBy, needsYou } = asked;
        return {
          undo: {
            undoId,
            ...(asked.saved && { saved: true as const }),
            ...(askedBy !== undefined && { askedBy: person(askedBy).name }),
            needsYou,
          },
        };
      },
    },
  ],
};
