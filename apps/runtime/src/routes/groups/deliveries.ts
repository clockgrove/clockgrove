import { AuthorizationRefusedError, DeliveryRefusedError } from "@clockgrove/application";
import { deliveryConsentCall, previewInboxCall } from "../../delivery-routes.js";
import { OBSERVE_GRANT } from "../../inspector.js";
import { refuseOnlooker } from "../../world-commands.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import {
  assertContextScope,
  jsonResponse,
  type RequestNote,
  readBoundedJson,
  readMetadata,
} from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    deliveries: true;
  }
}

/** A player's consent to deliveries, and the test inboxes. */
export const deliveriesRoutes: RouteGroup<"deliveries"> = {
  id: "deliveries",
  routes: [
    route({
      path: "/v1/runtime/deliveries/consent",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT },
      handle: (server, request, note, right) => delivery(server, request, note, right, null),
    }),
    route({
      path: "/v1/runtime/deliveries/preview-inbox",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "recorded-read" },
      handle: (server, request, note, right) => delivery(server, request, note, right, "preview"),
    }),
    route({
      path: "/v1/runtime/deliveries/fake-inbox",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "recorded-read" },
      handle: (server, request, note, right) => delivery(server, request, note, right, "fake"),
    }),
  ],
};

async function delivery(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
  sink: "fake" | "preview" | null,
): Promise<Response> {
  const inbox = sink !== null;
  try {
    const identified = await server.authenticator.identify(request.clone());
    const body = await readBoundedJson(request);
    const call = inbox ? previewInboxCall(body) : deliveryConsentCall(body);
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...call.target.scope, ...metadata };
    const context = await server.authenticator.authorize(
      identified,
      metadata,
      right.grant,
      right.access,
    );
    if (
      !context.privacyCeiling.allowedCategories.includes("conversation") ||
      context.personaId === undefined
    )
      throw new AuthorizationRefusedError("delivery access refused");
    assertContextScope(context, call.target.scope);
    if (!inbox) refuseOnlooker(context);
    note.authorization = "authorized";
    const stores = server.bindings.deliveries;
    if (stores === undefined) {
      note.outcome = "unavailable";
      return jsonResponse({ error: "delivery_unavailable" }, 503);
    }
    const answer =
      "consent" in call
        ? await stores((store) => store.configureConsent(context, call.target, call.consent))
        : await stores((store) =>
            sink === "fake"
              ? store.fakeInbox(context, call.target, call.after)
              : store.previewInbox(context, call.target, call.after),
          );
    note.outcome = "read";
    return jsonResponse(answer);
  } catch (error) {
    if (error instanceof DeliveryRefusedError) {
      note.outcome = "refused";
      return jsonResponse(
        { error: error.code },
        error.code === "delivery_target_invalid" ? 404 : 400,
      );
    }
    if (error !== null && typeof error === "object" && "code" in error && error.code === "23514") {
      note.outcome = "refused";
      return jsonResponse({ error: "delivery_policy_invalid" }, 400);
    }
    return server.observationRefusal(note, error);
  }
}
