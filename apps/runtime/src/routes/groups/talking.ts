import { GUEST_TALK_ROUTE } from "../../guest-shared.js";
import { OBSERVE_GRANT } from "../../inspector.js";
import { type RouteGroup } from "../group.js";
import { playOperation } from "../play.js";

declare module "../group.js" {
  interface RouteGroups {
    talking: true;
  }
}

/** A guest's talk with a resident; the worker holds it, as a visitor's own words may become one. */
export const talkingRoutes: RouteGroup<"talking"> = {
  id: "talking",
  routes: [
    playOperation({
      path: GUEST_TALK_ROUTE,
      logs: "world_command_answered",
      right: { grant: OBSERVE_GRANT },
      handle: (server, request, note) => server.guestTalk(request, note),
    }),
  ],
};
