import { AuthorizationRefusedError } from "@clockgrove/application";
import { OBSERVE_GRANT } from "../../inspector.js";
import { stringLeaves } from "../../sensitive-text.js";
import { VISITOR_DENIED } from "../../visitors.js";
import { WorldOwnerUnavailableError } from "../../world-commands.js";
import { decodeNewsAddressBody, decodeWorldNewsBody } from "../../world-news.js";
import { WORLD_NEWS_ADDRESS_ROUTE, WORLD_NEWS_ROUTE } from "../../world-news-kinds.js";
import { type GrantRight, type RouteGroup, type RouteServer, route } from "../group.js";
import { jsonResponse, type RequestNote, readBoundedText, readMetadata } from "../requests.js";

declare module "../group.js" {
  interface RouteGroups {
    news: true;
  }
}

/** A member's agreement to be told of news, and where a storyteller asked to be told for them. */
export const newsRoutes: RouteGroup<"news"> = {
  id: "news",
  routes: [
    route({
      path: WORLD_NEWS_ROUTE,
      logs: "runtime_action_answered",
      right: { grant: OBSERVE_GRANT },
      handle: worldNews,
    }),
    route({
      path: WORLD_NEWS_ADDRESS_ROUTE,
      logs: "runtime_action_answered",
      right: { grant: OBSERVE_GRANT },
      handle: newsAddress,
    }),
  ],
};

/** The caller's own agreement to be told of news here: anyone who may observe the world has one. */
async function worldNews(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  try {
    let body!: ReturnType<typeof decodeWorldNewsBody>;
    const identified = await server.authenticator.identifyWith(request, async () => {
      body = decodeWorldNewsBody(JSON.parse((await readBoundedText(request, 4096)) ?? ""));
      return body.scope;
    });
    const { scope, change } = body;
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...scope, ...metadata };
    const context = await server.authenticator.authorize(identified, metadata, right.grant);
    note.authorization = "authorized";
    const port = server.bindings.worldNews;
    if (port === undefined) throw new WorldOwnerUnavailableError();
    const sensitive = await server.sensitiveText(stringLeaves(change), scope, context, note);
    if (sensitive) return sensitive;
    const kept = await port.agree(scope, context, change);
    if (kept === undefined) throw new AuthorizationRefusedError(VISITOR_DENIED);
    const refused = typeof kept === "string";
    if (!refused && !change) await server.bindings.privateWorlds?.read?.(context);
    note.outcome = refused ? "refused" : change ? "committed" : "read";
    return jsonResponse(
      refused ? { error: "news-refused", reason: kept } : kept,
      refused ? 400 : 200,
      { "cache-control": "no-store" },
    );
  } catch (error) {
    return server.worldCommandFailure(note, error, true, true);
  }
}

/**
 * Keeps or ends a storyteller's registration for the caller, or only says that they may have one. Its
 * address comes sealed by the MCP endpoint, once the storyteller answered there (visitor-news.ts).
 */
async function newsAddress(
  server: RouteServer,
  request: Request,
  note: RequestNote,
  right: GrantRight,
): Promise<Response> {
  try {
    let body!: ReturnType<typeof decodeNewsAddressBody>;
    const identified = await server.authenticator.identifyWith(request, async () => {
      // The longest sealed address and its scope.
      body = decodeNewsAddressBody(JSON.parse((await readBoundedText(request, 16_384)) ?? ""));
      return body.scope;
    });
    const { scope, ...change } = body;
    const metadata = readMetadata(identified.correlationHeader);
    note.ids = { ...scope, ...metadata };
    const context = await server.authenticator.authorize(identified, metadata, right.grant);
    note.authorization = "authorized";
    const port = server.bindings.worldNews;
    if (port === undefined) throw new WorldOwnerUnavailableError();
    const status = await port.address(scope, context, change);
    if (status === "refused") throw new AuthorizationRefusedError(VISITOR_DENIED);
    if (status === "may") await server.bindings.privateWorlds?.read?.(context);
    note.outcome = status === "full" ? "refused" : status === "may" ? "read" : "committed";
    return jsonResponse({ status }, status === "full" ? 409 : 200, { "cache-control": "no-store" });
  } catch (error) {
    return server.worldCommandFailure(note, error, true, true);
  }
}
