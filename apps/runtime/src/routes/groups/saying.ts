import { AuthorizationRefusedError, normalizeInboundEnvelope } from "@clockgrove/application";
import {
  ContractDecodeError,
  DEFAULT_CHANNEL,
  decodeOpaqueId,
  decodeSayRequest,
} from "@clockgrove/contracts";
import { nowDate } from "../../clock.js";
import { CONVERSATION_REFUSAL_STATUS, ConversationRefusedError } from "../../conversations.js";
import { OBSERVE_GRANT } from "../../inspector.js";
import { sayAudience, scriptedSay } from "../../interactions.js";
import { refuseOnlooker } from "../../world-commands.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import {
  jsonResponse,
  type RequestNote,
  readBoundedJson,
  readMetadata,
  withSpeechReferral,
} from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    saying: true;
  }
}

/** Public Say. */
export const sayingRoutes: RouteGroup<"saying"> = {
  id: "saying",
  routes: [
    route({
      path: "/v1/runtime/say",
      logs: "scene_observation_answered",
      right: { grant: OBSERVE_GRANT },
      handle: say,
    }),
  ],
};

/**
 * Public Say: the addressed actor speaks a scripted line aloud, attributed to the caller whose
 * explicit action made it speak. Distinct from Talk: it needs no `conversation` category and is
 * never stored in a session.
 */
async function say(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  try {
    const identified = await server.authenticator.identify(request.clone());
    const say = decodeSayRequest(await readBoundedJson(request));
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...say.scope, ...metadata };
    const context = await server.authenticator.authorize(identified, metadata, right.grant);
    refuseOnlooker(context);
    const personaId = context.personaId;
    if (personaId === undefined) throw new AuthorizationRefusedError("say refused");
    note.authorization = "authorized";
    const unsafe = server.freeTextSafety(context, note);
    if (unsafe !== undefined) return unsafe;
    const sensitive = await server.sensitiveText(
      [say.text, say.messageId],
      say.scope,
      context,
      note,
    );
    if (sensitive !== undefined) return sensitive;
    const check = server.bindings
      .speechReferral?.(say.scope, context, decodeOpaqueId(say.messageId, "CommandId"), say.text)
      .catch(() => undefined);
    const held = await server.personalDetails([say.text], say.scope, context, note, request, {
      audience: "private",
    });
    if (held !== undefined) return withSpeechReferral(held, await check);
    const addressed = await server.addressed(say.scope, say.actorId, context, note);
    if (addressed instanceof Response) return withSpeechReferral(addressed, await check);
    note.outcome = "read";
    const participant = {
      ...context,
      personaId,
      sourceIdentityAssertion: {
        kind: "authenticated_session" as const,
        subject: identified.identity.externalIdentityId,
      },
    };
    const envelope = normalizeInboundEnvelope(
      participant,
      {
        scope: say.scope,
        actorId: say.actorId,
        participants: [{ principalId: context.principalId, personaId }],
        channel: say.channel ?? DEFAULT_CHANNEL,
        threadId: say.threadId ?? say.actorId,
        action: "say",
        privacyPolicy: "public_scene",
        contentParts: [{ type: "text", text: say.text }],
        idempotencyKey: say.messageId,
      },
      say.ingress,
    );
    if (envelope.replyMetadata !== null)
      throw new ContractDecodeError("say.ingress.replyMetadata", "Say has no private reply target");
    const state = await server.bindings.observation?.state?.(say.scope, context);
    const audience =
      state === undefined
        ? undefined
        : sayAudience(state, say.scope.spaceId, say.actorId, say.messageId);
    return withSpeechReferral(
      jsonResponse(scriptedSay(say, participant, nowDate().toISOString(), envelope, audience)),
      await check,
    );
  } catch (error) {
    if (error instanceof ConversationRefusedError)
      return jsonResponse({ error: error.code }, CONVERSATION_REFUSAL_STATUS[error.code]);
    return server.observationRefusal(note, error);
  }
}
