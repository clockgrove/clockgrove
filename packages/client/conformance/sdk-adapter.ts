import { decodeBrowserScope, type ObjectId } from "@clockgrove/contracts/client";
import {
  type ProjectionSocket,
  type Refused,
  SceneProjectionClient,
  type WorldAccess,
  WorldClient,
} from "../src/index.js";
import type { ConformanceAction, ConformanceAdapter, ConformanceEvent } from "./adapter.js";

/**
 * The SDK schedules with the global `setTimeout` and reads `performance.now()` and `Math.random()`,
 * so the caller controls those globals and `advance` moves them: Vitest's fake timers in-process,
 * a virtual timer queue in `sdk-stdio.mjs`.
 */
export interface ConformanceClock {
  advance(ms: number): Promise<void>;
}

// Promise continuations of the SDK (a reconnect awaiting the retired socket) settle within these.
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

/** The conformance adapter for `@clockgrove/client`: SceneProjectionClient and WorldClient. */
export function sdkAdapter(clock: ConformanceClock): ConformanceAdapter {
  return {
    async session(emit: (event: ConformanceEvent) => void) {
      let socket: ProjectionSocket | undefined;
      let scene: SceneProjectionClient | undefined;
      let world: WorldClient | undefined;
      let access: WorldAccess | undefined;
      let unauthorized = false;
      let refusing = false;
      let answer: ((response: Response | Promise<Response>) => void) | undefined;
      let requested: (() => void) | undefined;
      let running: Promise<void> | undefined;
      const fetch = async (url: URL | string | Request, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        const response = new Promise<Response>((resolve) => {
          answer = resolve;
        });
        emit({
          type: "request",
          method: init.method ?? "GET",
          path: new URL(String(url)).pathname,
          authorization: headers.get("authorization"),
          body: JSON.parse(String(init.body)),
        });
        requested?.();
        return response;
      };
      const finish = (result: object | Refused) => {
        emit({
          type: "result",
          result:
            "refused" in result
              ? { refused: result.refused, ...(unauthorized ? { unauthorized: true } : {}) }
              : { receipt: JSON.parse(JSON.stringify(result)) },
        });
      };
      const act = async (action: ConformanceAction): Promise<void> => {
        switch (action.type) {
          case "connect": {
            const scope = decodeBrowserScope(action.scope);
            const { credential: token } = action;
            access = {
              credential: async () => token,
              scope,
              unauthorized: () => {
                unauthorized = true;
              },
            };
            world = new WorldClient(action.origin, { fetch: fetch as typeof globalThis.fetch });
            scene = new SceneProjectionClient(
              scope,
              () => {
                if (refusing) throw new Error("socket refused");
                const opened: ProjectionSocket = {
                  onopen: null,
                  onmessage: null,
                  onclose: null,
                  onerror: null,
                  send: (frame) => {
                    if (socket === opened) emit({ type: "send", frame });
                  },
                  close: () => undefined,
                };
                socket = opened;
                emit({ type: "socket" });
                return opened;
              },
              (status, _scene, projection) =>
                emit({
                  type: "state",
                  status,
                  revision: projection ? projection.revision.toString() : null,
                  entities: projection
                    ? projection.entities.map(({ objectId }) => objectId).sort()
                    : [],
                }),
              undefined,
              ({ dedupeKey }) => emit({ type: "cue", dedupeKey }),
            );
            await scene.connect();
            break;
          }
          case "open":
            socket?.onopen?.();
            break;
          case "deliver":
            socket?.onmessage?.({ data: action.frame });
            break;
          case "close":
            socket?.onclose?.();
            break;
          case "error":
            socket?.onerror?.();
            break;
          case "refuse":
            refusing = true;
            break;
          case "signOut":
            access = undefined;
            break;
          case "advance":
            await clock.advance(action.ms);
            break;
          case "command": {
            if (!world) throw new Error("command before connect");
            unauthorized = false;
            const { command } = action;
            const request = new Promise<void>((resolve) => {
              requested = resolve;
            });
            const sent =
              command.kind === "say"
                ? world.say(access, command.actorId as ObjectId, command.text)
                : world.influence(
                    access,
                    command.objectId as ObjectId,
                    command.resourceKind,
                    command.expectedRevision,
                  );
            running = sent.then(finish);
            await Promise.race([running, request]);
            requested = undefined;
            break;
          }
          case "respond":
          case "unanswered": {
            if (!answer) throw new Error(`${action.type} without an outstanding request`);
            const respond = answer;
            answer = undefined;
            respond(
              action.type === "respond"
                ? Response.json(action.body, { status: action.status })
                : Promise.reject(new TypeError("fetch failed")),
            );
            await running;
            break;
          }
        }
        await settle();
      };
      return {
        act,
        end: async () => {
          await scene?.disconnect();
        },
      };
    },
  };
}
