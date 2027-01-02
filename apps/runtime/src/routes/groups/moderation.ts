import { AuthorizationRefusedError } from "@clockgrove/application";
import { ContractDecodeError } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { isGuestCredentialPrincipal, verifiedGuestScope } from "../../guest-shared.js";
import {
  type ModerationOperation,
  type ModerationRequest,
  moderationInputs,
  UnusableReportMoment,
} from "../../moderation.js";
import type { RuntimeScope } from "../../types.js";
import { WorldOwnerUnavailableError } from "../../world-commands.js";
import { type RouteGroup, route } from "../group.js";
import { jsonResponse, readBoundedJson, readMetadata } from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    moderation: true;
  }
  interface RouteBindings {
    moderate?(
      scope: RuntimeScope,
      context: TrustedExecutionContext,
      request: ModerationRequest,
    ): Promise<object>;
  }
}

export const moderationRoutes: RouteGroup<"moderation"> = {
  id: "moderation",
  routes: (Object.keys(moderationInputs) as ModerationOperation[]).map((operation) => {
    const player = operation === "report" || operation === "notices";
    const reads = operation === "reports" || operation === "latest" || operation === "notices";
    return route({
      path: `/v1/runtime/moderation/${operation}`,
      logs: reads ? "scene_observation_answered" : "runtime_action_answered",
      right: { grant: player ? "runtime:world-command" : "runtime:moderation-review" },
      async handle(server, request, note, right) {
        try {
          let input!: ModerationRequest["input"];
          const identified = await server.authenticator.identifyWith(request, async () => {
            const parsed = moderationInputs[operation].safeParse(
              await readBoundedJson(request, 8192),
            );
            if (!parsed.success) throw new ContractDecodeError("moderation", "invalid request");
            input = parsed.data;
            return input;
          });
          const { scope } = identified;
          if (isGuestCredentialPrincipal(identified.principalId)) {
            if (!player) throw new AuthorizationRefusedError("moderation refused");
            const bearer = request.headers.get("authorization")?.slice(7) ?? "";
            const issued = verifiedGuestScope(await server.authenticator.verifyToken(bearer));
            if (
              !issued ||
              issued.tenantId !== scope.tenantId ||
              issued.worldId !== scope.worldId ||
              issued.timelineId !== scope.timelineId ||
              issued.spaceId !== scope.spaceId
            )
              throw new AuthorizationRefusedError("guest world refused");
          }
          const metadata = readMetadata(identified.correlationHeader);
          note.ids = { ...scope, ...metadata };
          const context = await server.authenticator.authorize(identified, metadata, right.grant);
          if (
            !player &&
            (context.callerKind !== "person" ||
              (operation === "undo" && !context.roles.some((role) => role === "owner")))
          )
            throw new AuthorizationRefusedError("moderation refused");
          note.authorization = "authorized";
          const words = "note" in input ? input.note : "reason" in input ? input.reason : undefined;
          if (typeof words === "string") {
            const refusal = await server.sensitiveText([words], scope, context, note);
            if (refusal) return refusal;
          }
          if (!server.bindings.moderate) throw new WorldOwnerUnavailableError();
          const result = await server.bindings.moderate(scope, context, {
            operation,
            input,
          } as ModerationRequest);
          if (reads) note.outcome = "read";
          return jsonResponse(result);
        } catch (error) {
          if (error instanceof UnusableReportMoment) {
            note.authorization = "denied";
            note.code = "authorization_refused";
            return jsonResponse(
              {
                error: note.code,
                reason: "This moment can't be used. You can report this person without it.",
              },
              403,
            );
          }
          const failure =
            error instanceof Error && "code" in error && error.code === "42501"
              ? new AuthorizationRefusedError("moderation refused")
              : error;
          return server.worldCommandFailure(note, failure, true, true);
        }
      },
    });
  }),
};
