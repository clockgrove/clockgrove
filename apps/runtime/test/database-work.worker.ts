import worker, {
  countRuntimeEntries,
  SpaceDO as LocalSpace,
  type RuntimeEnvironment,
} from "../local/world-entry.js";
import { withHyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import * as entries from "./database-work.worker.js";

export * from "../local/world-entry.js";

export class SpaceDO extends LocalSpace {
  streamedStatements() {
    const connection = this.environment.HYPERDRIVE?.connectionString ?? "";
    return new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          await withHyperdrivePostgreSqlClient(
            connection,
            (first) =>
              withHyperdrivePostgreSqlClient(
                connection,
                async (second) => {
                  // Warm both sockets in order, then overlap two distinct flights.
                  await first.query("SELECT 1");
                  await second.query("SELECT 1");
                  await Promise.all([first.query("SELECT 1"), second.query("SELECT 1")]);
                },
                "dedicated",
              ),
            "dedicated",
          );
          controller.enqueue(new TextEncoder().encode("complete"));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
  }

  async parallelStatements() {
    return withHyperdrivePostgreSqlClient(
      this.environment.HYPERDRIVE?.connectionString ?? "",
      async (client) => {
        await Promise.all([client.query("SELECT 1"), client.query("SELECT 1")]);
        return "done";
      },
    );
  }
}

// Leave the test driver outside the production boundary to exercise the missing-context guard.
export default {
  ...worker,
  async fetch(request: Request, env: RuntimeEnvironment): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/parallel" || path === "/stream") {
      const owner = env.SPACE_DO.get(env.SPACE_DO.idFromName("probe")) as unknown as SpaceDO;
      if (path === "/stream") return new Response(await owner.streamedStatements());
      return new Response(await owner.parallelStatements());
    }
    if (path === "/untracked") {
      try {
        await withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
          client.query("SELECT 1"),
        );
      } catch (error) {
        return new Response((error as Error).stack);
      }
      return new Response("unexpected success");
    }
    return worker.fetch(request, env as Parameters<typeof worker.fetch>[1]);
  },
};

const { default: _driver, ...owners } = entries;
countRuntimeEntries(owners);
