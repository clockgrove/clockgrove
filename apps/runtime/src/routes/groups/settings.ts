import {
  AuthorizationRefusedError,
  DeliveryRefusedError,
  freeTextRefusal,
} from "@clockgrove/application";
import {
  ContractDecodeError,
  capBringing,
  decodeSettingsRequest,
  decodeSettingsTargetRequest,
  type SettingsReadRequest,
  type SettingsTargetRequest,
} from "@clockgrove/contracts";
import { ActorMuteRefusedError } from "@clockgrove/persistence";
import { ActorMuteTargetNotFoundError, GOVERN_GRANT } from "../../cognition.js";
import { OBSERVE_GRANT } from "../../inspector.js";
import { readMediaSettings } from "../../player-media.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import {
  assertContextScope,
  jsonResponse,
  type RequestNote,
  readBoundedJson,
  readMetadata,
  refusal,
} from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    settings: true;
  }
}

/** A player's settings, and one actor's consent and mute. */
export const settingsRoutes: RouteGroup<"settings"> = {
  id: "settings",
  routes: [
    route({
      path: "/v1/runtime/settings",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "recorded-read" },
      handle: (server, request, note, right) =>
        settings(server, request, note, right, "/v1/runtime/settings"),
    }),
    route({
      path: "/v1/runtime/settings/consent",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT, access: "recorded-read" },
      handle: (server, request, note, right) =>
        settings(server, request, note, right, "/v1/runtime/settings/consent"),
    }),
    route({
      path: "/v1/runtime/settings/mute",
      logs: "scene_observation_answered",
      right: { grant: GOVERN_GRANT, access: "recorded-read" },
      handle: (server, request, note, right) =>
        settings(server, request, note, right, "/v1/runtime/settings/mute"),
    }),
  ],
};

async function settings(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
  path: string,
): Promise<Response> {
  try {
    const identified = await server.authenticator.identify(request.clone());
    const body = await readBoundedJson(request);
    const input =
      path === "/v1/runtime/settings"
        ? decodeSettingsRequest(body)
        : decodeSettingsTargetRequest(body);
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...input, ...metadata };
    const authorize = () =>
      server.authenticator.authorize(identified, metadata, right.grant, right.access);
    const context = await authorize();
    assertContextScope(context, input);
    note.authorization = "authorized";
    let result: object;
    if (path === "/v1/runtime/settings") {
      const rules = server.bindings.safetyRules ?? [];
      const refusal = freeTextRefusal(context, rules);
      const bringing = await server.bindings.bringing?.(input, context);
      const cap = server.bindings.bringingCap;
      const bringingCap = cap === "invalid" ? { level: "off" as const } : cap;
      const { presents, forms, ...scope } = input as SettingsReadRequest;
      result = {
        ...scope,
        privacyCeiling: context.privacyCeiling,
        safety: {
          rules,
          freeText:
            refusal === "invalid"
              ? { status: "invalid" }
              : refusal
                ? { status: "refused", rule: refusal.rule, claim: refusal.claim }
                : { status: "allowed" },
        },
        ...readMediaSettings(await server.mediaGrant(scope, context), {
          presents: presents ?? "text",
          forms: forms ?? [],
        }),
        ...(bringing ? { bringing: capBringing(bringing, bringingCap) } : {}),
      };
    } else {
      const target = input as SettingsTargetRequest;
      if (path.endsWith("/consent")) {
        if (
          !context.privacyCeiling.allowedCategories.includes("conversation") ||
          context.personaId === undefined
        )
          throw new AuthorizationRefusedError("delivery access refused");
        if (target.sessionId === null)
          throw new ContractDecodeError("settings.sessionId", "expected session");
        const stores = server.bindings.deliveries;
        if (!stores) {
          note.outcome = "unavailable";
          return jsonResponse({ error: "delivery_unavailable" }, 503);
        }
        result = {
          ...target,
          consent: await stores((store) =>
            store.readConsent(context, {
              scope: target,
              actorId: target.actorId,
              sessionId: target.sessionId!,
            }),
          ),
        };
      } else {
        if (!context.privacyCeiling.allowedCategories.includes("private_cognition"))
          throw new AuthorizationRefusedError("actor-mute ceiling refused");
        const read = server.bindings.readActorMute;
        if (!read) {
          note.outcome = "unavailable";
          return jsonResponse({ error: "inspector_unavailable" }, 503);
        }
        result = { ...target, muted: await read(target, context) };
      }
    }
    // A policy or settings read can outlive the membership that authorized it.
    const current = await authorize();
    if (
      current.worldMembershipId !== context.worldMembershipId ||
      current.personaId !== context.personaId ||
      !context.privacyCeiling.allowedCategories.every((category) =>
        current.privacyCeiling.allowedCategories.includes(category),
      )
    )
      throw new AuthorizationRefusedError("settings access changed");
    await server.bindings.privateWorlds?.read?.(context);
    note.outcome = "read";
    return jsonResponse(result);
  } catch (error) {
    if (error instanceof DeliveryRefusedError) {
      note.outcome = "refused";
      return jsonResponse({ error: error.code }, 404);
    }
    if (error instanceof ActorMuteTargetNotFoundError)
      return refusal(note, "conversation_not_found", 404);
    // The database holds the caller to a live actor-govern membership of the space too.
    if (error instanceof ActorMuteRefusedError)
      return server.observationRefusal(note, new AuthorizationRefusedError("actor mute refused"));
    return server.observationRefusal(note, error);
  }
}
