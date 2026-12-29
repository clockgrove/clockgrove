import { nameReading } from "@clockgrove/kernel";
import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    speech: true;
  }
  interface LookFields {
    /** The visible characters a visitor can talk with (`GUEST_TALK_ROUTE`). */
    readonly residents: readonly { readonly id: string; readonly name: string }[];
  }
}

export const speechLookFamily: LookFamily<"speech"> = {
  id: "speech",
  looks: [
    {
      order: 20,
      playOnly: true,
      show({ view, state }) {
        // The listed characters that converse in their own voice, as `addressed` admits them to a talk.
        const residents = view.entities
          .filter(({ id }) => {
            const actor = state.entities.find((entity) => String(entity.objectId) === id);
            return (
              (actor?.conversationMode === "interpreted" ||
                actor?.conversationMode === "cognitive") &&
              (!actor.lifecycle || actor.lifecycle.status === "active")
            );
          })
          .map(({ id, name, ...item }) => ({ id, name, ...nameReading(item) }));
        return residents.length > 0 ? { residents } : {};
      },
    },
  ],
};
