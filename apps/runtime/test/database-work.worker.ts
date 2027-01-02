import { WorkflowEntrypoint } from "cloudflare:workers";
import { NO_METRICS } from "@clockgrove/application";
import worker, {
  countRuntimeEntries,
  SpaceDO as LocalSpace,
  type RuntimeEnvironment,
} from "../local/world-entry.js";
import { activationHintNotifier } from "../src/cloudflare-entry.js";
import { countedStub, databaseWork, retainWork, webhookRead } from "../src/database-work.js";
import {
  HyperdrivePostgreSqlClient,
  withHyperdrivePostgreSqlClient,
} from "../src/hyperdrive-postgres.js";
import { OwnerMailbox, SPACE_MAILBOX_BOUNDS } from "../src/mailbox.js";
import { OwnerActivation } from "../src/owner-activation.js";
import { hintPassDeadline } from "../src/perceptions.js";
import { unstalled } from "../src/play-metrics.js";
import * as entries from "./database-work.worker.js";

export * from "../local/world-entry.js";

// Use the local world's real authoring binding for a deterministic retry.
export class AuthoringWorkflow extends WorkflowEntrypoint<RuntimeEnvironment> {
  override async run(
    _event: unknown,
    step: {
      do(
        name: string,
        config: { retries: { limit: number; delay: number } },
        run: (context: { attempt: number }) => Promise<number>,
      ): Promise<number>;
      do(name: string, run: () => Promise<number>): Promise<number>;
    },
  ) {
    const attempts = await step.do(
      "retry",
      { retries: { limit: 1, delay: 1 } },
      async ({ attempt }) => {
        await withHyperdrivePostgreSqlClient(
          this.env.HYPERDRIVE?.connectionString ?? "",
          (client) => client.query("SELECT 1"),
        );
        if (attempt === 1) throw new Error("retry once");
        return attempt;
      },
    );
    return step.do("finish", async () => attempts);
  }
}

export class SpaceDO extends LocalSpace {
  async failedStatements() {
    await this.parallelStatements();
    throw new TypeError("owner failed");
  }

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

// A writer can stay on the first call's stack after its answer, awaiting the next act.
type NextAct = ReturnType<typeof Promise.withResolvers<OwnerActivation>>;
const probes = {
  async ownerTotals(stub: SpaceDO) {
    const owner = countedStub(stub);
    const body = await new Response(await owner.streamedStatements()).text();
    try {
      await owner.failedStatements();
    } catch (error) {
      if (!(error instanceof TypeError) || error.message !== "owner failed") throw error;
      return Response.json({ body, ...databaseWork()?.inclusive });
    }
    throw new Error("expected owner failure");
  },
  replay(env: RuntimeEnvironment, gate: Promise<void>) {
    return {
      delivery: webhookRead(async () => {
        await gate;
        await withHyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "", (client) =>
          client.query("SELECT 1"),
        );
        return new Response("delivered");
      }),
    };
  },
  opening(mailbox: OwnerMailbox, client: HyperdrivePostgreSqlClient, next: NextAct) {
    return mailbox.admit({ kind: "inspect" }, async () => {
      await client.query("SELECT 1");
      return {
        writer: next.promise.then((activation) => activation.counted(client).query("SELECT 3")),
      };
    });
  },
  waiting(
    mailbox: OwnerMailbox,
    client: HyperdrivePostgreSqlClient,
    next: NextAct,
    first: Promise<{ writer: Promise<unknown> }>,
  ) {
    return mailbox.admit({ kind: "inspect" }, async () => {
      const activation = new OwnerActivation(NO_METRICS, undefined);
      const { writer } = await first;
      await client.query("SELECT 2");
      next.resolve(activation);
      await writer;
    });
  },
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
    if (path === "/workflow" || path === "/status") {
      const binding = env.AUTHORING_WORKFLOW as unknown as {
        create(options: { id: string }): Promise<unknown>;
        get(id: string): Promise<{ status(): Promise<unknown> }>;
      };
      if (path === "/workflow") await binding.create({ id: "probe" });
      return Response.json(await (await binding.get("probe")).status());
    }
    if (path === "/mailbox") {
      const mailbox = new OwnerMailbox({
        bounds: () => SPACE_MAILBOX_BOUNDS,
        failed() {},
        retain() {},
      });
      const client = new HyperdrivePostgreSqlClient(env.HYPERDRIVE?.connectionString ?? "");
      try {
        const next = Promise.withResolvers<OwnerActivation>();
        const first = probes.opening(mailbox, client, next);
        await probes.waiting(mailbox, client, next, first);
        return new Response("done");
      } finally {
        await client.close();
      }
    }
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
    if (path === "/replay") {
      const gate = Promise.withResolvers<void>();
      const { delivery } = probes.replay(env, gate.promise);
      gate.resolve();
      return delivery;
    }
    if (path === "/parallel" || path === "/stream") {
      const owner = env.SPACE_DO.get(env.SPACE_DO.idFromName("probe")) as unknown as SpaceDO;
      if (path === "/stream") return probes.ownerTotals(owner);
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
