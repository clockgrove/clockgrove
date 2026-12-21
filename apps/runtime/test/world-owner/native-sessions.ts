import { DurableObject, env, RpcTarget } from "cloudflare:workers";
import type { Client } from "pg";
import {
  HyperdrivePostgreSqlClient,
  installNativeSessions,
} from "../../src/hyperdrive-postgres.js";

declare module "cloudflare:workers" {
  class RpcTarget {}
  interface WorkerBindings {
    LEARNING_SESSIONS?: {
      getByName(name: string): { acquire(url: string): Promise<Session & Disposable> & Session };
    };
  }
}

class Session extends RpcTarget {
  constructor(private readonly client: HyperdrivePostgreSqlClient) {
    super();
  }
  async execute(op: "query" | "close" | "confirm", text = "", values: readonly unknown[] = []) {
    try {
      if (op === "query") return await this.client.query(text, values);
      await this.client[op]();
      return { rows: [] };
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { failure: { ...error, message: error.message } };
    }
  }
  [Symbol.dispose]() {
    void this.client.close().catch(() => undefined);
  }
}

interface Bindings {
  HYPERDRIVE: { connectionString: string };
  MANAGEMENT_DATABASE_URL: string;
  WORLD_AUTHORIZATION_DATABASE_URL: string;
  NATIVE_RESEARCH_DATABASE_URL: string;
}

export class LearningSessions extends DurableObject<Bindings> {
  private readonly idle = new Map<Client, string>();
  constructor(
    private readonly state: { waitUntil(work: Promise<void>): void },
    private readonly bindings: Bindings,
  ) {
    super(state, bindings);
  }
  acquire(url: string) {
    const {
      HYPERDRIVE,
      MANAGEMENT_DATABASE_URL,
      WORLD_AUTHORIZATION_DATABASE_URL,
      NATIVE_RESEARCH_DATABASE_URL,
    } = this.bindings;
    if (
      ![
        HYPERDRIVE.connectionString,
        MANAGEMENT_DATABASE_URL,
        WORLD_AUTHORIZATION_DATABASE_URL,
        NATIVE_RESEARCH_DATABASE_URL,
      ].includes(url)
    )
      throw new Error("Unknown fixture connection");
    return new Session(new HyperdrivePostgreSqlClient(url, this));
  }
  take(url: string) {
    for (const [client, connection] of this.idle) {
      if (connection === url) {
        this.idle.delete(client);
        client.off("error", this.discard);
        return client;
      }
    }
    return undefined;
  }
  private readonly discard = () => {
    for (const client of this.idle.keys()) void client.end().catch(() => undefined);
    this.idle.clear();
  };
  async release(url: string, client: Client) {
    this.state.waitUntil(this.reset(url, client));
  }
  private async reset(url: string, client: Client) {
    client.on("error", this.discard);
    const reset = await client.query("DISCARD ALL").catch(() => undefined);
    // Match the existing native PostgreSQL bridge's connection bound.
    if (reset && this.idle.size < 16) this.idle.set(client, url);
    else await client.end();
  }
}

installNativeSessions((url) => {
  const pool = env.LEARNING_SESSIONS;
  if (!pool) return undefined;
  const session = pool.getByName("learning").acquire(url);
  const invoke = async (...args: Parameters<Session["execute"]>) => {
    const reply = await session.execute(...args);
    if ("failure" in reply) throw Object.assign(new Error(reply.failure.message), reply.failure);
    return reply;
  };
  return {
    query: (text, values) => invoke("query", text, values),
    confirm: async () => {
      await invoke("confirm");
    },
    close: async () => {
      try {
        await invoke("close");
      } finally {
        (await session)[Symbol.dispose]();
      }
    },
  };
});
