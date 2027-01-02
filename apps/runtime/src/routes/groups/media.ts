import {
  AuthorizationRefusedError,
  TokenRefusedError,
  VISITOR_WITHDRAW,
} from "@clockgrove/application";
import { decodeOpaqueId, mediaEntitlements } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { nowDate } from "../../clock.js";
import { OBSERVE_GRANT } from "../../inspector.js";
import {
  answerMedia,
  decodeMediaRequest,
  MEDIA_ROUTES,
  type MemberMediaPath,
  mediaFile,
  mediaOpening,
  NOT_OPENED,
  ownMedia,
  type PlayerMediaPort,
  sendFields,
} from "../../player-media.js";
import { checkedCaller } from "../../trusted-issuers.js";
import type { RuntimeScope } from "../../types.js";
import {
  refuseWatcher,
  type WorldCommandInput,
  WorldOwnerUnavailableError,
  worldAuthorization,
} from "../../world-commands.js";
import { type GrantRight, type RouteGroup, type RouteServer } from "../group.js";
import { playOperation } from "../play.js";
import {
  assertContextScope,
  jsonResponse,
  type RequestNote,
  readBoundedJson,
  readMetadata,
  worldResultStatus,
} from "../requests.js";

declare module "../group.js" {
  interface RouteBindings {
    appealMedia?(
      scope: RuntimeScope,
      sender: string,
      token: string,
      submit: boolean,
    ): Promise<string | null>;
    readonly playerMedia?: PlayerMediaPort | "invalid" | undefined;
  }
  interface RouteGroups {
    media: true;
  }
}

const memberRoutes: Readonly<Record<string, MemberMediaPath>> = {
  ...MEDIA_ROUTES,
  "/v1/runtime/media/appeal": "appeal",
  "/v1/runtime/media/appeal-status": "appeal-status",
};
export const mediaRoutes: RouteGroup<"media"> = {
  id: "media",
  routes: Object.entries(memberRoutes).map(([path, kind]) =>
    playOperation({
      path,
      logs: "scene_observation_answered",
      right: kind === "erase" ? { grant: OBSERVE_GRANT, access: "read" } : { grant: OBSERVE_GRANT },
      handle: (server, request, note, right) => media(server, request, note, right, kind),
    }),
  ),
};

async function media(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
  route: MemberMediaPath,
): Promise<Response> {
  const uploads =
    server.bindings.playerMedia === "invalid" ? undefined : server.bindings.playerMedia;
  // What the pack's author put there opens without a uploads.
  if (
    uploads === undefined &&
    route !== "open" &&
    route !== "appeal" &&
    route !== "appeal-status"
  ) {
    note.outcome = "unavailable";
    return jsonResponse(
      {
        error: "media_uploads_off",
        reason: "This world does not take files.",
      },
      503,
    );
  }
  // A sent file is the body, and stays unread until the sender may bring it: what it is comes in
  // the address, and nothing here copies it.
  const { url, headers } = request;
  const sent = route === "send" ? sendFields(url) : undefined;
  const original = sent ? new Request(url, { method: "POST", headers }) : request.clone();
  try {
    const identified = sent
      ? await server.authenticator.identifyWith(original, async () => sent)
      : await server.authenticator.identify(request.clone());
    const input = decodeMediaRequest(route, sent ?? (await readBoundedJson(request)));
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...input.scope, ...metadata };
    // What was brought on a branch is deleted there, as it was brought: by its members' own right.
    let context: TrustedContext;
    try {
      context = await server.authenticator.authorize(
        identified,
        metadata,
        right.grant,
        right.access,
      );
    } catch (error) {
      const former =
        error instanceof AuthorizationRefusedError ||
        (error instanceof TokenRefusedError && error.reason === "membership-banned");
      if (route !== "erase" || !former || !uploads) throw error;
      if ((identified.identity.callerKind ?? "person") !== "person") throw error;
      const authorization = {
        tenantId: input.scope.tenantId,
        principalId: identified.principalId,
        privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
      } as const;
      // Whoever left or was removed may still erase what they sent, and nothing else.
      const queued = await uploads.items(async (store) =>
        store.eraseFormer?.(
          authorization,
          input.scope,
          (input.item ?? input.thing ?? input.uploadId) as string,
        ),
      );
      if (queued === undefined) throw error;
      await finishErasing(server, queued);
      note.authorization = "authorized";
      note.outcome = "read";
      return jsonResponse({ erased: true }, 200);
    }
    assertContextScope(context, input.scope);
    refuseWatcher(context);
    if (
      context.personaId === undefined ||
      (context.callerKind !== "person" &&
        (route === "consent" || route === "send" || route === "erase"))
    )
      throw new AuthorizationRefusedError("media refused");
    note.authorization = "authorized";
    if (route === "appeal" || route === "appeal-status") {
      const status = await server.bindings.appealMedia?.(
        input.scope,
        context.principalId,
        input.appealToken!,
        route === "appeal",
      );
      note.outcome = status ? "read" : "refused";
      return status
        ? jsonResponse({ status }, 200)
        : jsonResponse({ error: "media_appeal_not_found" }, 404);
    }
    if (uploads === undefined || route === "open" || route === "file") {
      const { scope, event, item, presents = "text" } = input;
      // Asked anew each time: the play or the item, whose it is, and whether it may be opened.
      const opened = event
        ? await server.bindings.openedMedia?.(scope, context, event)
        : uploads && item && (await ownMedia(uploads, worldAuthorization(context), scope, item));
      note.outcome = opened ? "read" : "refused";
      if (!opened) return jsonResponse(NOT_OPENED, 404);
      const { allowed, granted } = await server.mediaGrant(scope, context);
      const gates = mediaEntitlements(allowed, granted, { presents, budgetSpent: false });
      if (uploads === undefined || route === "open") {
        await server.bindings.privateWorlds?.read?.(context);
        return jsonResponse(mediaOpening(opened, gates, uploads), 200);
      }
      const file = await mediaFile(opened, gates, uploads, scope, context.principalId);
      if (!file.ok) note.outcome = "refused";
      else await server.bindings.privateWorlds?.read?.(context);
      return file;
    }
    const file = { body: request.body, length: headers.get("content-length") };
    const authorization = worldAuthorization(context);
    const facts = route === "send" ? checkedCaller(identified.identity)?.media : undefined;
    const privateWorld =
      facts?.expires ??
      ((route === "status" || route === "consent" || route === "send") &&
        (await uploads.expiresWithWorld?.(input.scope, context)));
    const answer = await answerMedia(
      uploads,
      route,
      input,
      context,
      authorization,
      file,
      privateWorld,
      facts && uploads.prepareSend?.(input.scope, facts),
    );
    note.outcome = answer.status < 400 ? "read" : "refused";
    if (answer.queued !== undefined) await finishErasing(server, answer.queued);
    if (answer.status < 400 && (route === "status" || route === "collect"))
      await server.bindings.privateWorlds?.read?.(context);
    if (answer.withdraw !== undefined) {
      const gone = await withdrawMedia(server, original, input.scope, context, answer.withdraw);
      const body = gone ? answer.body : { ...answer.body, thing: "standing" };
      return jsonResponse(body, answer.status);
    }
    return jsonResponse(answer.body, answer.status);
  } catch (error) {
    return server.observationRefusal(note, error);
  }
}

/** The queued withdrawal now, so its holder is told at once; the scheduled pass retries what fails. */
async function finishErasing(server: RouteServer, key: string): Promise<void> {
  await server.bindings.eraseTorn?.(key).catch(() => undefined);
}

/**
 * Takes an erased thing out of the world as the deleting caller's own command, so its event names
 * its cause. Each attempt is a command of its own, so one refused is not the answer for ever; a
 * thing already out is `absent`, so it is taken out once.
 * False when the world couldn't take it now: the file and the words are already gone.
 */
async function withdrawMedia(
  server: RouteServer,
  request: Request,
  scope: RuntimeScope,
  context: TrustedContext,
  thing: string,
): Promise<boolean> {
  const { principalId, personaId, worldMembershipId } = context;
  const { tenantId, worldId, timelineId } = scope;
  const commandId = decodeOpaqueId(`media-withdraw:${crypto.randomUUID()}`, "CommandId");
  const note: RequestNote = { ids: {}, outcome: "refused", authorization: "not_evaluated" };
  let withdrawn = false;
  await server.submitWorldCommand(
    request,
    note,
    async (identified) => {
      const prepareBuilt = server.bindings.worldCommands?.prepareBuilt;
      if (prepareBuilt === undefined) throw new WorldOwnerUnavailableError();
      const metadata = readMetadata(identified.correlationHeader);
      const issuedAt = nowDate().toISOString();
      const prepared = await prepareBuilt(
        scope,
        identified.principalId,
        commandId,
        (fields) => ({
          scope,
          epochs: fields.epochs,
          command: {
            schemaVersion: 1,
            commandId,
            type: VISITOR_WITHDRAW,
            target: { version: 1, tenantId, worldId, timelineId, kind: "world", id: worldId },
            expected: {},
            issuedAt: fields.issuedAt ?? issuedAt,
            context: { version: 1, ...(fields.context ?? metadata) },
            attribution: {
              principalId,
              worldMembershipId,
              personaId,
              effectiveActorId: personaId,
              causalRootActionId: `action-${commandId}`,
            },
            payload: { schemaVersion: 1, thing },
          } as unknown as WorldCommandInput["command"],
        }),
        {
          correlationId: metadata.correlationId,
        },
      );
      if (prepared.input === undefined)
        throw new AuthorizationRefusedError("tenant membership required");
      return { input: prepared.input, prepared };
    },
    (result) => {
      // Refused as absent, it had already left, or never stood in this branch.
      const { value } = result;
      withdrawn =
        value.status === "committed" ||
        (value.status === "refused" && value.refusal.code === "absent");
      return jsonResponse({}, worldResultStatus(result));
    },
    // Deleting is taken in every world mode, as a clock control is.
    { physicalCommand: true, modeExempt: true, recordDenial: false },
  );
  return withdrawn;
}
