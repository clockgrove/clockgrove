// test-tier: 1
// test-seconds: 25
// test-claim: A storyteller registered over /mcp with one guest's token, and gone since, gets one signed signal that holds nothing but its handle in that guest's morning for news of their night; a lost one is sent again, a stale one, one past the limit and one for a guest it did not register for never.
// test-reason: The registration, the guest's agreement, their own perceptions and the signed post meet only across /mcp, the world's database and the cron's sweep.

import { PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { Webhook } from "standardwebhooks";
import { expect, it, onTestFinished } from "vitest";
import { installRuntimeClock, offsetClock } from "../src/clock.js";
import { sweepNewsSignals } from "../src/news-signals.js";
import { worldDatabase } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";

const ORIGIN = "https://teller.example";
const URL_ = `${ORIGIN}/news`;
const SECRET = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

it("tells the one registered storyteller once, in its player's morning", async () => {
  onTestFinished(() => installRuntimeClock(undefined));
  const posts: { headers: Record<string, string>; body: string }[] = [];
  let answer = async (_request: Request) => new Response(null, { status: 200 });
  const start = await guestWorlds(onTestFinished);
  const { world, call, fixture } = await start("town", true, undefined, {
    clientOrigins: [ORIGIN],
    outbound: (request) => {
      // The Worker's own Request class is not this realm's.
      const { url, method, headers } = request;
      return request
        .text()
        .then((body) => answer(new Request(url, { method, headers: [...headers], body })));
    },
  });
  const { runtime, world: memberships, signing } = fixture!;
  const sql = await worldDatabase(runtime);
  const join = async () =>
    (await call("shared_join")).value as { token: string; personaId: string };
  const [ada, bo] = [await join(), await join()];

  // It is night for both: their quiet hours began an hour ago and end in two.
  const begun = Date.now();
  const midnight = Math.floor(begun / MINUTE) % 1440;
  const quietHours = {
    startMinute: (midnight + 1380) % 1440,
    endMinute: (midnight + 120) % 1440,
  };
  const agreed = { on: true, kinds: ["friend"], timeZone: "UTC", quietHours, limit: 2 };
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
  let asked = 0;
  const { client, feed, register } = await teller(URL_);
  const handler = feed.createWebhookHandler();
  answer = (request) => {
    asked += 1;
    return handler(request);
  };
  const elsewhere = await teller("https://elsewhere.example/news");
  await expect(elsewhere.register(ada.token)).rejects.toThrow();
  await expect(register("not-a-token")).rejects.toThrow();
  expect(asked).toBe(0);
  await register(ada.token);
  expect(asked).toBe(1);
  const registered = () =>
    sql(
      "SELECT coalesce(string_agg(subscription_id, ','), '') FROM clockgrove.member_news_addresses",
    );
  const handle = await registered();
  expect(handle).toMatch(/^sub_/u);
  // It goes away, and only its address is left to post to.
  await client.close();

  let status = 200;
  const sweep = async (after: number) => {
    const offset = begun + after - Date.now();
    installRuntimeClock(offsetClock(() => offset));
    const before = posts.length;
    await sweepNewsSignals(runtime, {
      reader: new PostgreSqlWorldOwnerReader(runtime),
      world: memberships,
      codeVersion: "test",
      signing,
      clientOrigins: new Set([ORIGIN]),
      async sender({ url, headers, body }) {
        expect(url).toBe(URL_);
        posts.push({ headers: { ...headers }, body });
        return { status, body: "" };
      },
    });
    installRuntimeClock(undefined);
    return posts.slice(before);
  };
  const say = (token: string, text: string) => call("shared_say", { token, text });
  const decided = () =>
    sql(
      `SELECT string_agg((decision ->> 'status') || ':' || (decision ->> 'reason'), ',' ORDER BY decided_at)
         FROM clockgrove.member_news_signals`,
    );

  // Each hears something in the night. Nothing is sent then, however much there is.
  await say(bo.token, "The lamp went out.");
  await say(ada.token, "Good night, Bo.");
  await say(bo.token, "The gallery door is open.");
  expect(await sweep(15 * MINUTE)).toEqual([]);
  await say(bo.token, "Someone is on the stairs.");
  expect(await sweep(HOUR)).toEqual([]);
  expect(await decided()).toBe("delayed:quiet_hours");

  // What waits outlasts a change of her choices, and goes under the new ones.
  await call("news", { token: ada.token, timeZone: "Etc/UTC" });
  // Morning: one signal, signed with the storyteller's secret, that says only that there is news.
  const [signal, ...more] = await sweep(2 * HOUR + 5 * MINUTE);
  expect(more).toEqual([]);
  const event = new Webhook(SECRET).verify(signal!.body, signal!.headers) as Record<
    string,
    unknown
  >;
  expect(event).toEqual({
    eventId: expect.stringMatching(/^[0-9a-f]{64}$/u),
    name: "visitor.news",
    timestamp: expect.any(String),
    data: { handle },
    cursor: null,
  });
  const sent = JSON.stringify(signal);
  for (const known of [
    ...Object.values(world.scope),
    ada.token,
    ada.personaId,
    bo.personaId,
    "stairs",
  ])
    expect(sent).not.toContain(known);
  expect(await sweep(3 * HOUR)).toEqual([]);

  // Reading is Ada's own, from where she left off, whatever became of the signal.
  const heard = async () => JSON.stringify((await call("shared_wait", { token: ada.token })).value);
  const account = await heard();
  expect(account).toContain("The gallery door is open.");
  expect(account).toContain("Someone is on the stairs.");
  expect(await heard()).not.toContain("Someone is on the stairs.");

  // A signal lost on the way goes again under the same event id, then no more.
  await say(ada.token, "I am back.");
  await say(bo.token, "Come up.");
  status = 503;
  const [lost] = await sweep(4 * HOUR);
  status = 200;
  expect(await sweep(4 * HOUR + MINUTE)).toEqual([]);
  const [again, ...none] = await sweep(4 * HOUR + 6 * MINUTE);
  expect(none).toEqual([]);
  expect(JSON.parse(again!.body).eventId).toBe(JSON.parse(lost!.body).eventId);
  expect(await sweep(5 * HOUR)).toEqual([]);

  // Two were sent, and two is what Ada allowed.
  await say(ada.token, "I will rest.");
  await say(bo.token, "Sleep well.");
  expect(await sweep(6 * HOUR)).toEqual([]);
  // She allows more, and is told of what comes from then on. What waits for her morning until it is a day old is dropped.
  await call("news", { token: ada.token, limit: 5 });
  expect(await sweep(6 * HOUR)).toEqual([]);
  await say(bo.token, "The lamp is lit.");
  expect(await sweep(30 * MINUTE)).toEqual([]);
  expect(await decided()).toContain("delayed:quiet_hours");
  expect(await sweep(26 * HOUR)).toEqual([]);
  expect(await decided()).toContain("rejected:stale");
  // A day with nobody there ends no registration.
  expect(await registered()).toBe(handle);

  // Ending it, by the same token, leaves nothing to post to.
  const later = await teller(URL_);
  const laterHandler = later.feed.createWebhookHandler();
  answer = laterHandler;
  const subscription = await later.register(ada.token);
  expect(await registered()).toBe(handle);
  await subscription.cancel();
  expect(await registered()).toBe("");
}, 60_000);
