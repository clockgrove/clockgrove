import type { LookFamily } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    speech: true;
  }
  interface LookFields {
    /** For a guest looker who can see: the characters here it can talk with (`GUEST_TALK_ROUTE`). */
    readonly residents: readonly { readonly id: string; readonly name: string }[];
  }
}

export const speechLookFamily: LookFamily<"speech"> = {
  id: "speech",
  looks: [
    {
      order: 20,
      show({ view, state, guest }) {
        if (!guest) return {};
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
          .map(({ id, name }) => ({ id, name }));
        return residents.length > 0 ? { residents } : {};
      },
    },
  ],
};
