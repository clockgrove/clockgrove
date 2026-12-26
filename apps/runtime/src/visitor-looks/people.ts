import { visitorDark } from "@clockgrove/kernel";
import { presentVisitors } from "@clockgrove/persistence";
import { seesVisitorsAt } from "../scene-perceptions.js";
import type { Look } from "./family.js";

/**
 * The personas a look lists as the people here. Only a shared guest's look lists who is here: a
 * signed-in visitor's look keeps its existing shape and never names another visitor's persona. The
 * guest sees them only as a scene observer would: not in the dark, and with the perception policy's
 * full sight.
 */
export async function peopleHere({
  client,
  authorization,
  visitor,
  state,
  resources,
  view,
  guest,
  sight,
}: Look): ReturnType<typeof presentVisitors> {
  if (
    !guest ||
    visitorDark(sight.policy, view.spaceId, state, sight.observer.senses) ||
    !seesVisitorsAt(state, resources, view.spaceId, visitor.personaId)
  )
    return [];
  return presentVisitors(client, authorization, visitor, sight.beside);
}
