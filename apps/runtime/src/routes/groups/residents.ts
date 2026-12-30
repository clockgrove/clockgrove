import { AuthorizationRefusedError } from "@clockgrove/application";
import { decodeResidentHistoryRequest, type ResidentHistory } from "@clockgrove/contracts";
import { OBSERVE_GRANT } from "../../inspector.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import {
  entryRefusal,
  jsonResponse,
  type RequestNote,
  readBoundedJson,
  readMetadata,
  refusal,
} from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    residents: true;
  }
}

/** A resident's history, with the caller's own archived sessions. */
export const residentsRoutes: RouteGroup<"residents"> = {
  id: "residents",
  routes: [
    route({
      path: "/v1/runtime/residents/history",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "read" },
      handle: residentHistory,
    }),
  ],
};

async function residentHistory(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  try {
    const identified = await server.authenticator.identify(request.clone());
    if (note.inspection) note.inspection.principalId = identified.principalId;
    const body = await readBoundedJson(request);
    note.inspection?.target(body);
    const input = decodeResidentHistoryRequest(body);
    note.inspection?.select(input);
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...input, ...metadata };
    const context = await server.authenticator.authorize(
      identified,
      metadata,
      right.grant,
      right.access,
    );
    note.authorization = "authorized";
    const read = server.bindings.observation?.residentHistory;
    if (read === undefined) return refusal(note, "inspector_unavailable", 503);
    const history = await read(input, context);
    let archives: ResidentHistory["archives"] = "withheld";
    // A branch's physical read admits no conversation category, so its archives are authorized
    // under the branch's conversation membership, as the conversation routes authorize them.
    const conversation = input.timelineId.startsWith("branch:")
      ? await server.authenticator
          .authorize(identified, metadata, OBSERVE_GRANT, "conversation")
          .catch((error: unknown) => {
            if (error instanceof AuthorizationRefusedError) return undefined;
            throw error;
          })
      : context;
    if (
      conversation?.personaId !== undefined &&
      conversation.privacyCeiling.allowedCategories.includes("conversation")
    ) {
      const stores = server.bindings.conversations;
      if (stores === undefined) return refusal(note, "inspector_unavailable", 503);
      const participant = {
        ...conversation,
        personaId: conversation.personaId,
        sourceIdentityAssertion: {
          kind: "authenticated_session" as const,
          subject: identified.identity.externalIdentityId,
        },
      };
      const sessions = await stores((store) => store.list(participant, input, input.actorId));
      archives = sessions.flatMap((session) =>
        session.scope.spaceId === input.spaceId &&
        (session.state === "archived" || session.state === "locked")
          ? [
              {
                sessionId: session.sessionId,
                title: session.title,
                state: session.state,
                createdAt: session.createdAt,
                updatedAt: session.updatedAt,
              },
            ]
          : [],
      );
    }
    note.outcome = "read";
    const answer = { ...history, archives };
    note.inspection?.served(answer);
    return jsonResponse(answer);
  } catch (error) {
    return entryRefusal(note, error) ?? server.observationRefusal(note, error);
  }
}
