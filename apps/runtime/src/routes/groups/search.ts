import type { searchVisitorMedia } from "@clockgrove/application";
import { record, string } from "@clockgrove/contracts";
import type { TrustedExecutionContext } from "@clockgrove/contracts/trusted";
import type { RuntimeScope } from "../../types.js";
import { type RouteGroup, route } from "../group.js";
import { visitorRead } from "../visitor-read.js";

declare module "../group.js" {
  interface RouteGroups {
    search: true;
  }
}

declare module "../visitor-read.js" {
  interface VisitorReads {
    mediaSearch?(
      scope: RuntimeScope,
      context: TrustedExecutionContext,
      words: string,
    ): ReturnType<typeof searchVisitorMedia>;
  }
}

export const searchRoutes: RouteGroup<"search"> = {
  id: "search",
  routes: [
    route({
      path: "/v1/runtime/visitors/media-search",
      logs: "scene_observation_answered",
      right: { grant: "runtime:world-command", access: "command" },
      handle: (server, request, note, right) =>
        visitorRead(server, request, note, right, {
          name: "mediaSearch",
          texts: (words: string) => [words],
          split: (body) => {
            const { words, ...scope } = record(body, "search");
            return {
              scope,
              query: string(typeof words === "string" ? words.trim() : words, "search.words"),
            };
          },
          ask: async (read, scope, context, words) => ({
            answer: await read(scope, context, words),
            ok: true,
          }),
        }),
    }),
  ],
};
