import { ContractDecodeError } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { type NotebookQuery, notebookPlace, type readNotebook } from "../../notebook.js";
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
    /** What the visitor perceived and was told, a page at a time (`play_notebook`). */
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
        visitorRead<
          "notebook",
          {
            readonly about?: unknown;
            readonly thing?: unknown;
            readonly damage?: unknown;
            readonly before?: unknown;
          }
        >(server, request, note, right, {
          name: "notebook",
          scopeApart: true,
          ask: async (read, scope, context, { about, before, thing, damage }) => {
            if (
              damage !== undefined &&
              (damage !== true ||
                about !== undefined ||
                thing !== undefined ||
                before !== undefined)
            )
              throw new ContractDecodeError("damage", "pass damage alone");
            if (
              thing !== undefined &&
              (about !== undefined ||
                typeof thing !== "string" ||
                !thing.trim() ||
                thing.length > 256)
            )
              throw new ContractDecodeError("thing", "expected a thing id or name");
            if (
              about !== undefined &&
              (typeof about !== "string" || !about.trim() || about.length > 256)
            )
              throw new ContractDecodeError("about", "expected an id or name");
            const place = typeof before === "string" ? notebookPlace(before) : undefined;
            if (before !== undefined && !place)
              throw new ContractDecodeError("before", "expected the `earlier` of a page");
            const answer = await read(scope, context, {
              ...(about !== undefined && { about: about.trim() }),
              ...(thing !== undefined && { thing: thing.trim() }),
              ...(damage && { damage: true as const }),
              ...(place && { before: place }),
            });
            return { answer, ok: !("ok" in answer) };
          },
        }),
    }),
  ],
};
