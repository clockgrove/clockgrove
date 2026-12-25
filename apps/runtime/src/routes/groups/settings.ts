import {
  AuthorizationRefusedError,
  DeliveryRefusedError,
  freeTextRefusal,
} from "@clockgrove/application";
import {
  type ClientPresents,
  ContractDecodeError,
  capBringing,
  decodeSettingsRequest,
  decodeSettingsTargetRequest,
  MEDIA_KINDS,
  type MediaEntitlements,
  mediaEntitlements,
  type SettingsReadRequest,
  type SettingsRequest,
  type SettingsTargetRequest,
} from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { ActorMuteRefusedError } from "@clockgrove/persistence";
import { ActorMuteTargetNotFoundError, GOVERN_GRANT } from "../../cognition.js";
import { OBSERVE_GRANT } from "../../inspector.js";
import { deskBudgetSpent } from "../../media-desk.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import {
  assertContextScope,
  jsonResponse,
  type RequestNote,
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
    const body = await request.json();
    const input =
      path === "/v1/runtime/settings"
        ? decodeSettingsRequest(body)
        : decodeSettingsTargetRequest(body);
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...input, ...metadata };
    const context = await server.authenticator.authorize(
      identified,
      metadata,
      right.grant,
      right.access,
    );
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
        ...(await mediaRead(server, scope, presents ?? "text", context)),
        ...(forms?.length ? { forms } : {}),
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

/**
 * Each media kind gated by the installed pack, the caller's grant, what the caller's app presents
 * and the desk's budget, computed on every read; with the desk on and some kind allowed, the
 * world's signed pass for the desk to check before it makes anything.
 */
async function mediaRead(
  server: RouteServer,
  scope: SettingsRequest,
  presents: ClientPresents,
  context: TrustedContext,
): Promise<{ media: MediaEntitlements; mediaPass?: string }> {
  const { allowed, granted } = await server.mediaGrant(scope, context);
  const before = mediaEntitlements(allowed, granted, { presents, budgetSpent: false });
  const open = MEDIA_KINDS.filter((kind) => before[kind].allowed);
  const desk = server.bindings.mediaDesk;
  if (open.length === 0 || desk === undefined || desk === "invalid") return { media: before };
  if (await deskBudgetSpent(desk, scope, context.principalId))
    return { media: mediaEntitlements(allowed, granted, { presents, budgetSpent: true }) };
  return { media: before, mediaPass: await desk.signer.pass(scope, context.principalId, open) };
}
