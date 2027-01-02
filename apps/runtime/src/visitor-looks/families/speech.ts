import type { Narrator } from "@clockgrove/contracts";
import { isCharacter } from "@clockgrove/domain";
import { nameReading } from "@clockgrove/kernel";
import { narratorOf } from "../../visitors.js";
import type { Look, LookFamily, LookFields } from "../family.js";

declare module "../family.js" {
  interface LookFamilies {
    speech: true;
  }
  interface LookFields {
    /** Whoever lives here and is in sight. A visitor can talk (`GUEST_TALK_ROUTE`) with all but the silent. */
    readonly residents: readonly {
      readonly id: string;
      readonly name: string;
      readonly kind: "inhabitant";
      readonly silent?: true;
    }[];
    /** The voices the pack offers whoever tells the story, and the usual one. */
    readonly narrator: Narrator;
  }
}

export const speechLookFamily: LookFamily<"speech"> = {
  id: "speech",
  looks: [
    { order: 12, show: ({ sight: { policy } }) => narratorOf(policy) },
    {
      order: 20,
      playOnly: true,
      show: speakers,
      targets: speakers,
    },
  ],
};

export async function speakers({
  view,
  state,
}: Look): Promise<Partial<Pick<LookFields, "residents">>> {
  const residents = view.entities.flatMap(({ id, name, ...item }) => {
    const actor = state.entities.find((entity) => String(entity.objectId) === id);
    if (!isCharacter(actor)) return [];
    // Those that converse in their own voice, as `addressed` admits them to a talk.
    const talks =
      actor.conversationMode === "interpreted" || actor.conversationMode === "cognitive";
    return {
      id,
      name,
      ...nameReading(item),
      kind: "inhabitant" as const,
      ...(!talks && { silent: true as const }),
    };
  });
  return residents.length > 0 ? { residents } : {};
}
