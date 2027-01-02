import { readQuestions } from "@clockgrove/persistence";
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
    /** The keeper asks to start this world again and waits for this player's yes (`docs/protocols/private-worlds.md`). */
    restart: {
      readonly askedBy?: string;
      readonly privateWorldId: string;
      readonly answer: string;
    };
  }
}

export const undoingLookFamily: LookFamily<"undoing"> = {
  id: "undoing",
  looks: [
    {
      order: 900,
      async show({ requests, client, authorization, visitor, person }) {
        const { undo, restart } =
          requests?.questions ?? (await readQuestions(client, authorization, visitor));
        const by = (asked: { readonly askedBy?: string }) =>
          asked.askedBy === undefined ? {} : { askedBy: person(asked.askedBy).name };
        return {
          ...(undo && { undo: { ...undo, ...by(undo) } }),
          ...(restart && {
            restart: {
              ...by(restart),
              privateWorldId: visitor.worldId,
              answer:
                'Everyone here must agree to start again. To answer, use play_start with operation "restart" and this privateWorldId.',
            },
          }),
        };
      },
    },
  ],
};
