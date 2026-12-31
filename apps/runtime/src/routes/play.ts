import type { RuntimeLogEvent } from "@clockgrove/application";
import { type RouteRight, type RouteServer, route } from "./group.js";
import type { RequestNote } from "./requests.js";

type Operation = {
  logs: RuntimeLogEvent;
  run(server: RouteServer, input: Request, note: RequestNote): Promise<Response>;
};
const operations = new Map<string, Operation>();

/** Bind the same grant and application handler for MCP and HTTP. The MCP input carries
 * the caller, private metadata and exact command bytes. It never goes through fetch. */
export function playOperation<Right extends RouteRight>(spec: {
  path: string;
  logs: RuntimeLogEvent;
  right: Right;
  handle(server: RouteServer, input: Request, note: RequestNote, right: Right): Promise<Response>;
}) {
  operations.set(spec.path, {
    logs: spec.logs,
    run: (server, input, note) => spec.handle(server, input, note, spec.right),
  });
  return route(spec);
}

export function playOperationFor(name: string) {
  const operation = operations.get(name);
  if (!operation) throw new Error("Unsupported play operation");
  return operation;
}
