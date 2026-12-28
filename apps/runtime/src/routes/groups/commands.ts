import { type RouteGroup, route } from "../group.js";

declare module "../group.js" {
  interface RouteGroups {
    commands: true;
  }
}

/** World commands, visitors' among them; the worker plays them for its MCP door too. */
export const commandsRoutes: RouteGroup<"commands"> = {
  id: "commands",
  routes: [
    route({
      path: "/v1/runtime/visitors/preview",
      logs: "world_command_answered",
      right: { checks: "command" },
      handle: (server, request, note) => server.worldCommand(request, note, undefined, true),
    }),
    route({
      path: "/v1/runtime/commands",
      logs: "world_command_answered",
      right: { checks: "command" },
      handle: (server, request, note) => server.worldCommand(request, note),
    }),
  ],
};
