import { AuthorizationRefusedError, resolveInboundSourceIdentity } from "@clockgrove/application";
import { type BrowserScope, decodeOpaqueId, type VoiceMode } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import {
  BRANCH_SESSION_ROUTES,
  CONVERSATION_REFUSAL_STATUS,
  CONVERSATION_ROUTES,
  type ConversationCall,
  ConversationRefusedError,
  type ConversationRoute,
  conversationCall,
  FREE_TEXT_CONVERSATION_ROUTES,
  lastTalkFrame,
  READ_CONVERSATION_ROUTES,
} from "../../conversations.js";
import { OBSERVE_GRANT } from "../../inspector.js";
import { refuseOnlooker } from "../../world-commands.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import {
  jsonResponse,
  ownerInterrupted,
  type RequestNote,
  readBoundedJson,
  readMetadata,
  withSpeechReferral,
} from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    conversations: true;
  }
}

/** Private Talk and its sessions. */
export const conversationsRoutes: RouteGroup<"conversations"> = {
  id: "conversations",
  routes: CONVERSATION_ROUTES.map((path) =>
    route({
      path,
      logs: "scene_observation_answered",
      right: BRANCH_SESSION_ROUTES.has(path)
        ? { grant: OBSERVE_GRANT, access: "conversation" }
        : { grant: OBSERVE_GRANT },
      handle: (server, request, note, right) => conversation(server, request, note, right, path),
    }),
  ),
};

/** The free text a conversation call sends: Talk's text and a session's title. */
function conversationTexts(route: ConversationRoute, body: unknown): string[] {
  if (
    route !== "/v1/runtime/conversations/create" &&
    route !== "/v1/runtime/conversations/title" &&
    route !== "/v1/runtime/talk"
  )
    return [];
  if (typeof body !== "object" || body === null) return [];
  const { text, title, messageId } = body as {
    text?: unknown;
    title?: unknown;
    messageId?: unknown;
  };
  return [text, title, messageId].filter((value): value is string => typeof value === "string");
}

/** The conversation text the actor will hear: Talk's message, or the one a new chat opens with. */
function conversationHeard(route: ConversationRoute, body: unknown): string[] {
  if (route !== "/v1/runtime/conversations/create" && route !== "/v1/runtime/talk") return [];
  const { text } = (typeof body === "object" && body !== null ? body : {}) as { text?: unknown };
  return typeof text === "string" ? [text] : [];
}

/** A conversation's title, which only its sender sees. */
function conversationTitle(route: ConversationRoute, body: unknown): string[] {
  if (route !== "/v1/runtime/conversations/create" && route !== "/v1/runtime/conversations/title")
    return [];
  const { title } = (typeof body === "object" && body !== null ? body : {}) as { title?: unknown };
  return typeof title === "string" ? [title] : [];
}

/**
 * Private Caretaker Talk and its sessions, under the observe grant, a `conversation` ceiling and
 * a resolved persona, the policy the interaction card's Talk action reports. A new session
 * addresses only an entity projected in the request's space that declares a Conversation mode,
 * and opens in that voice. Rows are the participant's own (migration 0034); nothing here reaches
 * the scene.
 */
async function conversation(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
  route: ConversationRoute,
): Promise<Response> {
  try {
    const identified = await server.authenticator.identify(request.clone());
    const body: unknown = await readBoundedJson(request);
    const call = conversationCall(route, body);
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...call.scope, ...metadata };
    const branchSession =
      call.scope.timelineId.startsWith("branch:") && BRANCH_SESSION_ROUTES.has(route);
    const context = await server.authenticator.authorize(
      identified,
      metadata,
      right.grant,
      branchSession ? right.access : undefined,
    );
    const personaId = context.personaId;
    if (
      !context.privacyCeiling.allowedCategories.includes("conversation") ||
      personaId === undefined
    )
      throw new AuthorizationRefusedError("conversation refused");
    if (!READ_CONVERSATION_ROUTES.has(route)) refuseOnlooker(context);
    note.authorization = "authorized";
    // Only the routes that send or open free text; a player's own reads, cancel and delete stay.
    if (FREE_TEXT_CONVERSATION_ROUTES.has(route)) {
      const unsafe = server.freeTextSafety(context, note);
      if (unsafe !== undefined) return unsafe;
    }
    const sensitive = await server.sensitiveText(
      conversationTexts(route, body),
      call.scope,
      context,
      note,
    );
    if (sensitive !== undefined) return sensitive;
    const participant = {
      ...context,
      personaId,
      sourceIdentityAssertion: {
        kind: "authenticated_session" as const,
        subject: identified.identity.externalIdentityId,
      },
    };
    // A retry of a Talk message already accepted joins or resumes its turn: it was judged when
    // first sent, so it is not judged again (docs/protocols/conversations.md).
    const heard = conversationHeard(route, body);
    const held = (await acceptedTalk(server, route, body, call.scope, participant))
      ? undefined
      : await server.personalDetails(heard, call.scope, context, note, request, {
          audience: "private",
        });
    if (held !== undefined) {
      // No actor turn will run the normal Talk check for a held message.
      const text = heard[0];
      if (!text) return held;
      return withSpeechReferral(
        held,
        await server.bindings
          .speechReferral?.(
            call.scope,
            context,
            decodeOpaqueId(crypto.randomUUID(), "CommandId"),
            text,
          )
          .catch(() => undefined),
      );
    }
    const titleHeld = await server.personalDetails(
      conversationTitle(route, body),
      call.scope,
      context,
      note,
      request,
      { audience: "solo" },
    );
    if (titleHeld) return titleHeld;
    const stores = server.bindings.conversations;
    if (stores === undefined) {
      note.outcome = "unavailable";
      return jsonResponse({ error: "conversation_unavailable" }, 503);
    }
    let voice: VoiceMode | undefined;
    if (call.actorId !== undefined) {
      const addressed = await server.addressed(
        call.scope,
        call.actorId,
        context,
        note,
        route !== "/v1/runtime/conversations/create",
      );
      if (addressed instanceof Response) return addressed;
      voice = addressed;
      if (branchSession && server.bindings.prepareConversationPartition) {
        // A conversation needs a real partition for its messages and runs. Hydrate the pinned
        // physical cut using the observer's separate authority to view the addressed actor.
        const observer = await server.authenticator.authorize(
          identified,
          metadata,
          OBSERVE_GRANT,
          "read",
        );
        await server.bindings.prepareConversationPartition(observer, call.scope);
      }
    }
    resolveInboundSourceIdentity(participant, call.ingress);
    if (call.owner !== undefined)
      return await turn(server, request, note, call.scope, call.owner, participant, context);
    if (call.run === undefined) throw new Error("conversation call has no store operation");
    const run = call.run;
    const answer = await stores((store) => run(store, participant, voice));
    note.outcome = "read";
    return jsonResponse(answer);
  } catch (error) {
    if (error instanceof ConversationRefusedError) {
      note.outcome = error.code === "conversation_not_found" ? "refused" : "conflict";
      return jsonResponse({ error: error.code }, CONVERSATION_REFUSAL_STATUS[error.code]);
    }
    return server.observationRefusal(note, error);
  }
}

/**
 * A call its session's actor owner answers. Talk streams NDJSON when the client asks for it with
 * `Accept: application/x-ndjson`; otherwise it answers the stream's last frame as JSON. An owner
 * lost before the outcome (its stream ends early, or the platform reports the object reset or
 * disconnected) answers `503 turn_interrupted`: the turn is durable, so the same message ID
 * resumes it. Every other owner error falls through to the route's error mapping.
 */
async function turn(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  scope: BrowserScope,
  owner: NonNullable<ConversationCall["owner"]>,
  participant: Parameters<NonNullable<ConversationCall["run"]>>[1],
  context: TrustedContext,
): Promise<Response> {
  const owners = server.bindings.turns;
  const stores = server.bindings.conversations;
  if (owners === undefined || stores === undefined) {
    note.outcome = "unavailable";
    return jsonResponse({ error: "conversation_unavailable" }, 503);
  }
  const actorId = await stores((store) => store.actorOf(participant, scope, owner.sessionId));
  let answer: Awaited<ReturnType<typeof owner.run>>;
  try {
    answer = await owner.run(owners, actorId, participant, context);
  } catch (error) {
    // Only a lost owner (reset, evicted or disconnected) interrupts the turn; any other failure
    // keeps the route's own error mapping.
    if (!ownerInterrupted(error)) throw error;
    note.outcome = "unavailable";
    return jsonResponse({ error: "turn_interrupted" }, 503);
  }
  if (answer instanceof ReadableStream) {
    note.outcome = "read";
    if (request.headers.get("accept")?.includes("application/x-ndjson"))
      return new Response(answer, { headers: { "content-type": "application/x-ndjson" } });
    const last = await lastTalkFrame(answer);
    if (last === undefined || last.type === "delta" || last.type === "tool") {
      note.outcome = "unavailable";
      return jsonResponse({ error: "turn_interrupted" }, 503);
    }
    if (last.type === "receipt") return jsonResponse(last.receipt);
    note.outcome = "conflict";
    return jsonResponse({ error: last.error }, last.status);
  }
  if (answer.refused !== undefined) {
    note.outcome = answer.refused.endsWith("not_found") ? "refused" : "conflict";
    return jsonResponse({ error: answer.refused }, CONVERSATION_REFUSAL_STATUS[answer.refused]);
  }
  note.outcome = "read";
  return jsonResponse(answer.value);
}

/**
 * Whether a Talk names a message its session already accepted as a turn. The store refuses the
 * same message ID with other text (`message_id_reused`), so only an exact retry skips the judge.
 */
async function acceptedTalk(
  server: RouteServer,
  route: ConversationRoute,
  body: unknown,
  scope: BrowserScope,
  participant: Parameters<NonNullable<ConversationCall["run"]>>[1],
): Promise<boolean> {
  const stores = server.bindings.conversations;
  if (route !== "/v1/runtime/talk" || stores === undefined) return false;
  const { sessionId, messageId } = (typeof body === "object" && body !== null ? body : {}) as {
    sessionId?: unknown;
    messageId?: unknown;
  };
  if (typeof sessionId !== "string" || typeof messageId !== "string") return false;
  try {
    await stores((store) => store.turnStatus(participant, { scope, sessionId, messageId }));
    return true;
  } catch {
    return false;
  }
}
