import { visitorBodySenses, visitorDark } from "@clockgrove/kernel";
import { presentVisitors } from "@clockgrove/persistence";
import { recognisesVisitorsAt } from "../scene-perceptions.js";
import type { Look } from "./family.js";

/**
 * The personas a look lists as the people here. Only a shared guest's look lists who is here: a
 * signed-in visitor's look keeps its existing shape and never names another visitor's persona. The
 * guest can recognise voices in darkness, but that does not let them count cards in other hands.
 */
export async function peopleHere(
  { client, authorization, visitor, state, resources, view, guest, sight }: Look,
  sightOnly = false,
): ReturnType<typeof presentVisitors> {
  if (!guest) return [];
  const senses = visitorBodySenses(sight.policy);
  const dark =
    visitorDark(sight.policy, view.spaceId, state, sight.observer.senses) ||
    !senses.includes("sight");
  if (
    (dark && (sightOnly || !senses.includes("hearing"))) ||
    !recognisesVisitorsAt(
      state,
      resources,
      view.spaceId,
      visitor.personaId,
      dark ? "sound" : "sight",
    )
  )
    return [];
  return presentVisitors(client, authorization, visitor, sight.beside);
}
