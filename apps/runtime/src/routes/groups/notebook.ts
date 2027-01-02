import { ContractDecodeError } from "@clockgrove/contracts";
import type { TrustedExecutionContext as TrustedContext } from "@clockgrove/contracts/trusted";
import { guestCitation } from "../../guest-citations.js";
import { type NotebookQuery, notebookPlace, type readNotebook } from "../../notebook.js";
import type { RuntimeScope } from "../../types.js";
import { whyComic } from "../../why-comic.js";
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
            readonly why?: unknown;
            readonly damage?: unknown;
            readonly before?: unknown;
          }
        >(server, request, note, right, {
          name: "notebook",
          scopeApart: true,
          ask: async (read, scope, context, { about, before, thing, damage, why }) => {
            if (
              why !== undefined &&
              (thing === undefined ||
                before !== undefined ||
                (why !== true && (typeof why !== "string" || !/^[0-9a-f]{64}$/u.test(why))))
            )
              throw new ContractDecodeError("why", "expected a thing and true or its strip key");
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
              ...(why !== undefined && { firsthand: true as const }),
              ...(damage && { damage: true as const }),
              ...(place && { before: place }),
            });
            if ("ok" in answer) return { answer, ok: false };
            const changes = answer.changes?.map((step) =>
              step.kind === "change" && step.cause
                ? { ...step, cause: guestCitation(step.cause) }
                : step,
            );
            const page = changes ? { ...answer, changes } : answer;
            if (why !== undefined)
              return {
                ok: true,
                answer: await whyComic(page, why, server.bindings.worldMedia, {
                  scope,
                  holder: JSON.stringify([context.principalId, context.personaId]),
                  grant: () => server.mediaGrant(scope, context),
                }),
              };
            const entries = answer.entries.map((entry) => ({
              ...entry,
              eventId: guestCitation(entry.eventId),
            }));
            return { answer: { ...page, entries }, ok: true };
          },
        }),
    }),
  ],
};
