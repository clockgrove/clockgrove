import { AsyncLocalStorage } from "node:async_hooks";
import { createPrivateGameWorld } from "@clockgrove/simulator";
import { callRecord } from "../src/private-game-calls.js";
import { openPrivateGames as openHandler } from "../src/private-games.js";
import { openGameStore } from "./private-game-store.js";

type HandlerOptions = Parameters<typeof openHandler>[0];

interface PlayRequest {
  operation: string;
  request: Request;
  setting?: boolean | "too-large" | "invalid";
  assisted?: boolean;
}

async function setting(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return "invalid";
  const bytes = new Uint8Array(8192);
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (size + value.length > bytes.length) {
        await reader.cancel();
        return "too-large";
      }
      bytes.set(value, size);
      size += value.length;
    }
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)),
    );
    if (
      value &&
      typeof value === "object" &&
      Object.keys(value).length === 1 &&
      "enabled" in value &&
      typeof value.enabled === "boolean"
    )
      return value.enabled;
  } catch {
    return "invalid";
  }
  return "invalid";
}

/** The local world's private games, kept in `directory` across server restarts. */
export function openPrivateGames(
  options: Omit<HandlerOptions, "store" | "guest" | "environment"> & {
    directory: string;
    now: () => number;
  },
) {
  const { directory, now, ...rest } = options;
  const store = openGameStore(directory, now);
  // Keep each request's operation across the shared handler's asynchronous authentication.
  const requests = new AsyncLocalStorage<PlayRequest>();
  const games = openHandler({
    ...rest,
    store: {
      ...store,
      audit(viewer, id, operation, decision) {
        store.audit(viewer, id, requests.getStore()?.operation ?? operation, decision);
      },
      play(id, owner, inspector, actionId, run) {
        const context = requests.getStore();
        if (!context) return store.play(id, owner, inspector, actionId, run);
        const { operation, request, setting: enabled } = context;
        return store.play(id, owner, inspector, actionId, (saved) => {
          const result = run(saved);
          if (result.call.app === null) result.call.tool = operation;
          if (result.response && !result.response.ok) return result;
          const reply = (data: object, outcome = "ok", status = 200) => ({
            response: Response.json(data, { status, headers: { "cache-control": "no-store" } }),
            call: callRecord(result.call, outcome),
          });
          if (operation === "assists" && enabled !== undefined) {
            if (enabled === "too-large")
              return reply({ error: "request-too-large" }, "request-too-large", 413);
            if (enabled === "invalid") return reply({ error: "invalid-body" }, "invalid-body", 400);
            store.setAssists(id, enabled);
            return reply({ assists: enabled });
          }
          context.assisted = store.assists(id);
          if (
            operation === "hint" &&
            request.method === "GET" &&
            (!context.assisted || options.definition.policy.game?.hints?.policy === "off")
          )
            return reply({ hint: null });
          if (!context.assisted && ["hint", "actions", "way-back"].includes(operation))
            return reply(
              { refusal: { code: "hints-off", reason: "Assists are off." } },
              "hints-off",
            );
          if (operation !== "actions" && operation !== "way-back") return result;
          const issuer = { issue: () => ({ gameId: id, guestId: owner }) };
          const game = createPrivateGameWorld(options.definition, issuer).resume(
            issuer,
            saved.journal,
          );
          if (operation === "actions") return reply({ actions: game.availableActions() });
          const { searchParams } = new URL(request.url);
          const place = searchParams.get("place");
          if (!place || searchParams.size !== 1)
            return reply({ error: "invalid-query" }, "invalid-query", 400);
          return reply({ path: game.wayBack(place) });
        });
      },
    },
    guest: { issuer: "urn:clockgrove:private-games", audience: "clockgrove-local" },
    environment: "local",
  });
  return {
    ...games,
    bind(...args: Parameters<typeof games.bind>) {
      const bound = games.bind(...args);
      return {
        ...bound,
        async fetch(request: Request): Promise<Response> {
          const url = new URL(request.url);
          const route = /^\/v1\/private-games\/[^/]+(?:\/([^/]+))?$/u.exec(url.pathname);
          if (!route) return bound.fetch(request);
          const operation = route[1] ?? "answer";
          const context: PlayRequest = { operation, request };
          let forwarded = request;
          // Use the shared read and player-only call paths for authorization, validation and logging.
          if (request.method === "GET" && ["actions", "way-back"].includes(operation)) {
            url.pathname = url.pathname.replace(/[^/]+$/u, "answer");
            forwarded = new Request(url, request);
          } else if (request.method === "POST" && operation === "assists") {
            context.setting = await setting(request);
            url.pathname = url.pathname.replace(/[^/]+$/u, "calls");
            forwarded = new Request(url, {
              method: "POST",
              headers: request.headers,
              body: "{}",
            });
          }
          const response = await requests.run(context, () => bound.fetch(forwarded));
          if (!context.assisted || !response.ok || operation === "calls") return response;
          const data = await response.json();
          if (!data || typeof data !== "object") throw new Error("Expected a game response");
          return Response.json({ ...data, assists: true }, response);
        },
      };
    },
    async close() {
      store.close();
      await games.close();
    },
  };
}
