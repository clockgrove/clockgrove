import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { ConformanceAction, ConformanceAdapter, ConformanceEvent } from "./adapter.js";

/**
 * The process adapter: one child process per scenario, speaking NDJSON. The runner writes one
 * action per line to its stdin; the child writes events, then `{"type":"done"}` once that action
 * has settled, or `{"type":"error","message":...}` if it could not perform it.
 */
export function stdioAdapter(
  command: string,
  args: readonly string[],
  // An action the child never settles fails its scenario after this long.
  timeoutMs = 10_000,
): ConformanceAdapter {
  return {
    async session(emit: (event: ConformanceEvent) => void) {
      const child = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
      const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
      let settled: { resolve: () => void; reject: (error: Error) => void } | undefined;
      const fail = (message: string) => {
        settled?.reject(new Error(message));
        settled = undefined;
      };
      child.once("error", (error) => fail(`adapter process: ${error.message}`));
      void exited.then(() => fail(`adapter process exited (code ${child.exitCode})`));
      createInterface({ input: child.stdout }).on("line", (line) => {
        if (!line.trim()) return;
        let event: { type?: unknown; message?: unknown };
        try {
          event = JSON.parse(line);
        } catch {
          fail(`adapter wrote a line that is not JSON: ${line.slice(0, 200)}`);
          return;
        }
        if (event.type === "done") {
          settled?.resolve();
          settled = undefined;
        } else if (event.type === "error") fail(`adapter error: ${String(event.message)}`);
        else emit(event as ConformanceEvent);
      });
      return {
        act: (action: ConformanceAction) =>
          new Promise<void>((resolve, reject) => {
            const timer = setTimeout(
              () => fail(`adapter did not settle ${action.type} within ${timeoutMs} ms`),
              timeoutMs,
            );
            settled = {
              resolve: () => {
                clearTimeout(timer);
                resolve();
              },
              reject: (error) => {
                clearTimeout(timer);
                reject(error);
              },
            };
            child.stdin.write(`${JSON.stringify(action)}\n`);
          }),
        end: async () => {
          child.stdin.end();
          const timer = setTimeout(() => child.kill(), timeoutMs);
          await exited;
          clearTimeout(timer);
        },
      };
    },
  };
}

/** Serves one session of an in-process adapter over NDJSON: the child side of `stdioAdapter`. */
export async function serveStdio(
  adapter: ConformanceAdapter,
  input: Readable = process.stdin,
  output: Writable = process.stdout,
): Promise<void> {
  const write = (value: object) => output.write(`${JSON.stringify(value)}\n`);
  const session = await adapter.session(write);
  for await (const line of createInterface({ input })) {
    if (!line.trim()) continue;
    try {
      await session.act(JSON.parse(line) as ConformanceAction);
      write({ type: "done" });
    } catch (error) {
      write({ type: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }
  await session.end();
}
