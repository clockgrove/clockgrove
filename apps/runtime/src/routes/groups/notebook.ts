import { ContractDecodeError } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import type { NotebookQuery, readNotebook } from "../../notebook.js";
import type { RuntimeScope } from "../../types.js";
import { type RouteGroup, route } from "../group.js";
import { visitorRead } from "../visitor-read.js";

declare module "../group.js" {
  interface RouteGroups {
    notebook: true;
  }
}

declare module "../visitor-read.js" {
  interface VisitorReads {
    /** What the visitor perceived and was told, a page at a time (`shared_notebook`). */
    notebook?(
      scope: RuntimeScope,
      context: TrustedContext,
      query: NotebookQuery,
    ): ReturnType<typeof readNotebook>;
  }
}

/** What a player perceived and was told, and by whom. */
export const notebookRoutes: RouteGroup<"notebook"> = {
  id: "notebook",
  routes: [
    route({
      path: "/v1/runtime/visitors/notebook",
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-command", access: "command" },
      handle: (server, request, note, right) =>
        visitorRead<"notebook", { readonly about?: unknown; readonly before?: unknown }>(
          server,
          request,
          note,
          right,
          {
            name: "notebook",
            scopeApart: true,
            ask: async (read, scope, context, { about, before }) => {
              if (
                about !== undefined &&
                (typeof about !== "string" || !about.trim() || about.length > 256)
              )
                throw new ContractDecodeError("about", "expected an id or name");
              // As the last page's `earlier` gave it: a place in the journal, within a bigint.
              if (
                before !== undefined &&
                (typeof before !== "string" || !/^\d{1,18}$/u.test(before))
              )
                throw new ContractDecodeError("before", "expected the `earlier` of a page");
              const answer = await read(scope, context, {
                ...(about !== undefined && { about: about.trim() }),
                ...(before !== undefined && { before: BigInt(before) }),
              });
              return { answer, ok: !("ok" in answer) };
            },
          },
        ),
    }),
  ],
};
