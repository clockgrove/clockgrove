import { ContractDecodeError } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import type { RuntimeScope } from "../../types.js";
import type { PostgreSqlCommandOwner } from "../../world-commands.js";
import { type RouteGroup, route } from "../group.js";
import { visitorRead } from "../visitor-read.js";

declare module "../group.js" {
  interface RouteGroups {
    left: true;
  }
}

declare module "../visitor-read.js" {
  interface VisitorReads {
    /** Who left a photo or recording the visitor can reach, and when (`shared_who_left`). */
    visitorLeft?(
      scope: RuntimeScope,
      context: TrustedContext,
      target: string,
      before?: string,
    ): ReturnType<PostgreSqlCommandOwner["visitorLeft"]>;
  }
}

/** What others left where a visitor can reach it. */
export const leftRoutes: RouteGroup<"left"> = {
  id: "left",
  routes: [
    route({
      path: "/v1/runtime/visitors/left",
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-command", access: "command" },
      handle: (server, request, note, right) =>
        visitorRead<"visitorLeft", { readonly target?: unknown; readonly before?: unknown }>(
          server,
          request,
          note,
          right,
          {
            name: "visitorLeft",
            scopeApart: true,
            ask: async (read, scope, context, { target, before }) => {
              if (typeof target !== "string" || !target || target.length > 256)
                throw new ContractDecodeError("target", "expected a thing's id or name");
              // As the last answer's `earlier` gave it: a place in the journal, within a bigint.
              if (
                before !== undefined &&
                (typeof before !== "string" || !/^\d{1,18}$/u.test(before))
              )
                throw new ContractDecodeError(
                  "before",
                  "expected the `earlier` of the last answer",
                );
              const answer = await read(scope, context, target, before);
              return { answer, ok: answer.ok };
            },
          },
        ),
    }),
  ],
};
