import worker, {
  countRuntimeEntries,
  SpaceDO as LocalSpace,
  type RuntimeEnvironment,
} from "../local/world-entry.js";
import { activationHintNotifier } from "../src/cloudflare-entry.js";
import { retainWork } from "../src/database-work.js";
import { withHyperdrivePostgreSqlClient } from "../src/hyperdrive-postgres.js";
import { hintPassDeadline } from "../src/perceptions.js";
import { unstalled } from "../src/play-metrics.js";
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

const probes = {
  buffered(media: boolean) {
    return media
      ? new Response(new Uint8Array(1000), {
          headers: { "content-type": "audio/mp4", "content-length": "1000" },
        })
      : Response.json({ a: 1 });
  },
  delayed(env: RuntimeEnvironment, gate: Promise<void>, done: () => void, hint: boolean) {
    const operation = async () => {
      await gate;
      try {
        await retainWork(
          withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
            client.query("SELECT 1"),
          ),
        );
      } finally {
        done();
      }
    };
    if (!hint) return unstalled(0, operation);
    return hintPassDeadline(operation, 0).catch((error) => error.code);
  },
  hints(env: RuntimeEnvironment, loops: Promise<unknown>[]) {
    const notifier = activationHintNotifier(env, (loop) => loops.push(loop));
    return notifier.notify({
      outcome: "committed",
      events: [
        {
          tenantId: "tenant:probe",
          worldId: "world:probe",
          timelineId: "timeline:probe",
          type: "visitor.say",
        },
      ],
    } as unknown as Parameters<typeof notifier.notify>[0]);
  },
};
countRuntimeEntries({ default: probes });

// Leave the test driver outside the production boundary to exercise the missing-context guard.
export default {
  ...worker,
  async fetch(request: Request, env: RuntimeEnvironment): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/buffered" || path === "/media") return probes.buffered(path === "/media");
    if (path === "/delayed" || path === "/late-hint") {
      const gate = Promise.withResolvers<void>();
      const done = Promise.withResolvers<void>();
      const answer = await probes.delayed(env, gate.promise, done.resolve, path === "/late-hint");
      gate.resolve();
      await done.promise;
      return Response.json(answer);
    }
    if (path === "/hints") {
      const loops: Promise<unknown>[] = [];
      await Promise.all([probes.hints(env, loops), probes.hints(env, loops)]);
      await Promise.all(loops);
      return Response.json(loops.length);
    }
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
        if (
          error instanceof Error &&
          error.message === "PostgreSQL send outside counted Worker work" &&
          error.stack?.includes("execute")
        )
          return new Response("guarded at execute");
        return new Response("wrong error", { status: 500 });
      }
      return new Response("unexpected success");
    }
    return worker.fetch(request, env as Parameters<typeof worker.fetch>[1]);
  },
};

const { default: _driver, ...owners } = entries;
countRuntimeEntries(owners);
