import { AuthenticationRefusedError, IDENTITY_LINK_GRANT } from "@clockgrove/application";
import { IDENTITY_LINK_ROUTE } from "@clockgrove/contracts";
import { guestJoin } from "../../guest-admission.js";
import { GUEST_JOIN_ROUTE } from "../../guest-shared.js";
import { identityLink } from "../../identity-links.js";
import {
  authenticationRefusalBody,
  authenticationRefusalStatus,
} from "../../trusted-composition.js";
import { type RouteGroup, type RouteServer, route } from "../group.js";
import { jsonResponse, type RequestNote, readBoundedText, readMetadata } from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    identity: true;
  }
}

/** Who a token's bearer is: linking a second identity, and a guest's first arrival. */
export const identityRoutes: RouteGroup<"identity"> = {
  id: "identity",
  routes: [
    route({
      path: IDENTITY_LINK_ROUTE,
      logs: "runtime_action_answered",
      right: { grant: IDENTITY_LINK_GRANT },
      handle: linkIdentity,
    }),
    route({
      path: GUEST_JOIN_ROUTE,
      logs: "runtime_action_answered",
      right: { checks: "guest" },
      handle: joinAsGuest,
    }),
  ],
};

/** `identityLink` asks for the link grant itself, and answers every other refusal. */
async function linkIdentity(
  server: RouteServer,
  request: Request,
  note: RequestNote,
): Promise<Response> {
  try {
    return await identityLink(
      request,
      server.authenticator,
      server.bindings.identityLinking,
      note,
      (max) => readBoundedText(request, max),
    );
  } catch (error) {
    if (!(error instanceof AuthenticationRefusedError)) throw error;
    note.authorization = "unauthenticated";
    note.code = "authentication_refused";
    return jsonResponse(authenticationRefusalBody(error), authenticationRefusalStatus(error), {
      "cache-control": "no-store",
    });
  }
}

async function joinAsGuest(
  server: RouteServer,
  request: Request,
  note: RequestNote,
): Promise<Response> {
  try {
    return await guestJoin(
      request,
      server.authenticator,
      server.bindings.identityLinking,
      note,
      (max) => readBoundedText(request, max),
      readMetadata,
    );
  } catch (error) {
    if (!(error instanceof AuthenticationRefusedError))
      return server.worldCommandFailure(note, error, true, true);
    note.authorization = "unauthenticated";
    note.code = "authentication_refused";
    return jsonResponse(authenticationRefusalBody(error), authenticationRefusalStatus(error), {
      "cache-control": "no-store",
    });
  }
}
