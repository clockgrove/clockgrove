import { decodeObservationRequest, decodeWorldDirectoryRequest } from "@clockgrove/contracts";
import { type RouteGroup, type RouteServer, route } from "../group.js";
import {
  jsonResponse,
  type RequestNote,
  readBoundedJson,
  readMetadata,
  refusal,
} from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    worlds: true;
  }
}

/** The caller's own worlds, and whether one is ready. Each read checks the caller's memberships. */
export const worldsRoutes: RouteGroup<"worlds"> = {
  id: "worlds",
  routes: [
    route({
      path: "/v1/runtime/world-directory",
      logs: "scene_observation_answered",
      right: { checks: "membership" },
      handle: worldDirectory,
    }),
    route({
      path: "/v1/runtime/world-readiness",
      logs: "scene_observation_answered",
      right: { checks: "membership" },
      handle: worldReadiness,
    }),
  ],
};

/**
 * The observer world directory: authentication only, then the principal's observable scopes.
 * The body names no scope; the observe grant is applied per membership by the directory read.
 */
async function worldDirectory(
  server: RouteServer,
  request: Request,
  note: RequestNote,
): Promise<Response> {
  try {
    const authenticated = await server.authenticator.authenticatePrincipal(request);
    decodeWorldDirectoryRequest(await readBoundedJson(request));
    note.ids = readMetadata(authenticated.correlationHeader);
    const read = server.bindings.worldDirectory;
    if (read === undefined) return refusal(note, "inspector_unavailable", 503);
    const directory = await read(authenticated.principalId);
    note.authorization = "authorized";
    note.outcome = "read";
    return jsonResponse(directory);
  } catch (error) {
    return server.observationRefusal(note, error);
  }
}

/** Whether the observer's world is ready: authentication, then the observe grant, then readiness. */
async function worldReadiness(
  server: RouteServer,
  request: Request,
  note: RequestNote,
): Promise<Response> {
  try {
    const authenticated = await server.authenticator.authenticatePrincipal(request);
    const { version: _version, ...scope } = decodeObservationRequest(
      await readBoundedJson(request),
    );
    note.ids = { ...scope, ...readMetadata(authenticated.correlationHeader) };
    const read = server.bindings.worldReadiness;
    if (read === undefined) return refusal(note, "inspector_unavailable", 503);
    const readiness = await read(authenticated.principalId, scope);
    if (readiness === undefined) {
      note.authorization = "denied";
      return refusal(note, "authorization_refused", 403);
    }
    note.authorization = "authorized";
    if (readiness === "ready") {
      note.outcome = "read";
      return jsonResponse({ version: 1, readiness });
    }
    note.outcome = "refused";
    return jsonResponse({ error: "world_not_ready", readiness }, 409);
  } catch (error) {
    return server.observationRefusal(note, error);
  }
}
