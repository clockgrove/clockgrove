import {
  ContractDecodeError,
  decodeAuthoringWorkflowRequest,
  decodeStartAuthoringWorkflowRequest,
  encodeAuthoringWorkflowView,
} from "@clockgrove/contracts";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import {
  jsonResponse,
  type RequestNote,
  readBoundedJson,
  readMetadata,
  refusal,
} from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    authoring: true;
  }
}

/** The authoring workflow: starting or steering one, and reading it. */
export const authoringRoutes: RouteGroup<"authoring"> = {
  id: "authoring",
  routes: [
    route({
      path: "/v1/runtime/authoring-workflow/start",
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-author" },
      handle: startAuthoringWorkflow,
    }),
    route({
      path: "/v1/runtime/authoring-workflow",
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-author", access: "read" },
      handle: authoringWorkflow,
    }),
  ],
};

async function startAuthoringWorkflow(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  try {
    let body: unknown;
    const identified = await server.authenticator.identifyWith(
      request,
      async () => (body = await readBoundedJson(request)),
    );
    const input = decodeStartAuthoringWorkflowRequest(body);
    const common = { ...identified, commandId: input.applicationRunId };
    const metadata = server.authenticator.metadata(common);
    note.ids = {
      tenantId: input.tenantId,
      worldId: input.worldId,
      timelineId: input.timelineId,
      spaceId: input.spaceId,
      ...metadata,
    };
    const context = await server.authenticator.authorize(common, metadata, right.grant);
    note.authorization = "authorized";
    const start = server.bindings.startAuthoringWorkflow;
    if (!start) return refusal(note, "owner_unavailable", 503);
    const mode = request.headers.get("x-clockgrove-authoring");
    if (mode !== null && mode !== "start" && mode !== "resume" && mode !== "archive")
      throw new ContractDecodeError("x-clockgrove-authoring", "invalid delivery mode");
    const { providerStatus, ...view } = await start(input, context, mode);
    note.outcome = "committed";
    return jsonResponse(
      encodeAuthoringWorkflowView(view),
      200,
      providerStatus ? { "x-clockgrove-authoring-status": providerStatus } : {},
    );
  } catch (error) {
    return server.observationRefusal(note, error);
  }
}

async function authoringWorkflow(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  try {
    const identified = await server.authenticator.identify(request.clone());
    const input = decodeAuthoringWorkflowRequest(await readBoundedJson(request));
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...input, ...metadata };
    const context = await server.authenticator.authorize(
      identified,
      metadata,
      right.grant,
      right.access,
    );
    note.authorization = "authorized";
    const read = server.bindings.authoringWorkflow;
    if (!read) return refusal(note, "inspector_unavailable", 503);
    const view = await read(input, context);
    note.outcome = "read";
    return jsonResponse(encodeAuthoringWorkflowView(view));
  } catch (error) {
    return server.observationRefusal(note, error);
  }
}
