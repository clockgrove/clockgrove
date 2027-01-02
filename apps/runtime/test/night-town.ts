import { AsyncLocalStorage } from "node:async_hooks";
import {
  PostgreSqlWorldAuthorizationReader,
  PostgreSqlWorldOwnerReader,
  WebCryptoKeyring,
} from "@clockgrove/persistence";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import type { WebhookSender } from "@modelcontextprotocol/server/ext/events";
import { expect, type OnTestFinishedHandler } from "vitest";
import { installRuntimeClock, offsetClock } from "../src/clock.js";
import { type NewsSweep, sweepNewsSignals } from "../src/news-signals.js";
import { worldDatabase } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";
import { withClient } from "./world-fixture.js";

const ORIGIN = "https://teller.example";
export const URL_ = `${ORIGIN}/news`;
export const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
const LOT = "beacon.store";

/** How far ahead of the platform's a sweep's clock runs, seen by that sweep alone. */
const ahead = new AsyncLocalStorage<number>();
installRuntimeClock(offsetClock(() => ahead.getStore() ?? 0));

type Answer = (request: Request) => Promise<Response>;

/** A town at night, whose hall can be claimed under the rule `lapse` if there is one, two guests in it who agreed to be told of friends, and a storyteller's address. */
export async function nightTown(
  onTestFinished: (handler: OnTestFinishedHandler) => void,
  limit: number,
  lapse?: object,
  /** Its games, whose turns are then the only news the guests agree to. */
  games?: readonly object[],
  bell = false,
  time: "own" | "play" = "play",
) {
  const posts: { headers: Record<string, string>; body: string }[] = [];
  let answer: Answer = async () => new Response(null, { status: 200 });
  const start = await guestWorlds(onTestFinished);
  const { world, call, fixture } = await start("town", true, undefined, {
    clientOrigins: [ORIGIN],
    bell,
    ...(games && { time }),
    // The lamp in the hall lights the gallery, which is dark without it.
    policy: ({ spaces, entities }) => ({
      spaces: spaces.map((space) => ({
        ...space,
        ...(space.id === "beacon.gallery" && { dark: true }),
        ...(space.id === "beacon.hall" && { lights: ["beacon.gallery"] }),
        // Claims need a lot, which nothing leads to.
        ...(lapse && {
          exits: space.id === LOT ? [] : space.exits.filter(({ to }) => to !== LOT),
          ...(space.id === LOT && { denyEntry: "Bare ground." }),
        }),
      })),
      entities: entities.map((item) =>
        item.id === "beacon.glass" ? { ...item, light: { flame: true, heat: true } } : item,
      ),
      ...(games && { games }),
      ...(lapse && {
        commons: {
          claimable: ["beacon.hall"],
          lots: [LOT],
          claims: { standing: "stays", lapse },
          quorum: 2,
          builderRoles: ["world-member"],
          residentRoles: ["world-member"],
          materials: [],
          recipes: [],
          settings: [],
        },
      }),
    }),
    refereeScript: {
      ...(bell && {
        "Knock.": { kind: "act" as const, act: { kind: "knock" }, answers: { first: "none" } },
      }),
      "Light the lamp.": { kind: "act", act: { kind: "light", target: "beacon.glass" } },
    },
    outbound: (request) => {
      // The Worker's own Request class is not this realm's.
      const { url, method, headers } = request;
      return request
        .text()
        .then((body) => answer(new Request(url, { method, headers: [...headers], body })));
    },
  });
  const { runtime, environment, keyring } = fixture!;
  const sql = await worldDatabase(runtime);
  const join = async () => (await call("play_join")).value as { token: string; personaId: string };
  const [ada, bo] = [await join(), await join()];

  // It is night for both: their quiet hours began an hour ago and end in two.
  const begun = Date.now();
  const midnight = Math.floor(begun / MINUTE) % 1440;
  const quietHours = {
    startMinute: (midnight + 1380) % 1440,
    endMinute: (midnight + 120) % 1440,
  };
  const agreed = {
    on: true,
    kinds: [games ? "turn" : "friend"],
    timeZone: "UTC",
    quietHours,
    limit,
  };
  for (const { token } of [ada, bo])
    expect((await call("news", { token, ...agreed })).value).toMatchObject(agreed);

  // The storyteller registers for Ada alone, by the SDK's own client.
  const teller = async (url: string) => {
    const feed = new EventsClientExtension({ webhook: { url, secretProvider: () => SECRET } });
    const client = new Client(
      { name: "teller", version: "1.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } }, extensions: [feed] },
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(`${world.origin}/mcp`)));
    onTestFinished(() => client.close());
    const register = (token: string) =>
      feed.subscribe({ name: "visitor.news", arguments: { token }, delivery: "webhook" });
    return { client, feed, register };
  };
  const registered = () =>
    sql(
      "SELECT coalesce(string_agg(subscription_id, ','), '') FROM clockgrove.member_news_addresses",
    );
  let receive = async () => 200;
  const sweep = async (after: number, keys = keyring) => {
    const options: NewsSweep = {
      withMember: (operation) =>
        withClient(environment, (client) =>
          operation(client, { reader: new PostgreSqlWorldOwnerReader(client) }),
        ),
      world: {
        resolveWorld: (...args) =>
          withClient(environment, (client) =>
            new PostgreSqlWorldAuthorizationReader(client).resolveWorld(...args),
          ),
      },
      codeVersion: "test",
      keys: await WebCryptoKeyring.fromJson(keys),
      clientOrigins: new Set([ORIGIN]),
      async sender({ url, headers, body }: Parameters<WebhookSender>[0]) {
        expect(url).toBe(URL_);
        posts.push({ headers: { ...headers }, body });
        return { status: await receive(), body: "" };
      },
    };
    const before = posts.length;
    await ahead.run(begun + after - Date.now(), () => sweepNewsSignals(runtime, options));
    return posts.slice(before);
  };
  const say = (token: string, text: string) => call("say", { token, text });
  const decided = () =>
    sql(
      `SELECT string_agg((decision ->> 'status') || ':' || (decision ->> 'reason'), ',' ORDER BY decided_at)
         FROM clockgrove.member_news_signals`,
    );
  return {
    ...{
      world,
      call,
      runtime,
      keyring,
      sql,
      ada,
      bo,
      begun,
      teller,
      registered,
      sweep,
      say,
      decided,
    },
    /** Answers what the Worker sends to the internet. */
    answers(by: Answer) {
      answer = by;
    },
    /** Answers each signal with a status. */
    receives(by: typeof receive) {
      receive = by;
    },
  };
}
