// test-tier: 1
// test-seconds: 45
// test-claim: A storyteller registered over /mcp with one guest's token, and gone since, gets one signed signal that holds nothing but its handle in that guest's morning for news of their night; a lost one is sent again, a stale one, one past the limit and one for a guest it did not register for never. A registration outlives a new sealing key and a late 410, and news outlives a change of the agreement.
// test-reason: The registration, the guest's agreement, their own perceptions and the signed post meet only across /mcp, the world's database and the cron's sweep.

import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import {
  PostgreSqlWorldOwnerReader,
  WebCryptoKeyring,
  withClientTransaction,
} from "@clockgrove/persistence";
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

/** A town at night, two guests in it who agreed to be told of friends, and a storyteller's address. */
async function nightTown(limit: number) {
  onTestFinished(() => installRuntimeClock(undefined));
  const posts: { headers: Record<string, string>; body: string }[] = [];
  let answer = async (_request: Request) => new Response(null, { status: 200 });
  const start = await guestWorlds(onTestFinished);
  const { world, call, fixture } = await start("town", true, undefined, {
    clientOrigins: [ORIGIN],
    // The lamp in the hall lights the gallery, which is dark without it.
    policy: ({ spaces, entities }) => ({
      spaces: spaces.map((space) =>
        space.id === "beacon.gallery"
          ? { ...space, dark: true }
          : space.id === "beacon.hall"
            ? { ...space, lights: ["beacon.gallery"] }
            : space,
      ),
      entities: entities.map((item) =>
        item.id === "beacon.glass" ? { ...item, light: true } : item,
      ),
    }),
    refereeScript: {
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
  const { runtime, world: memberships, keyring } = fixture!;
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
  const agreed = { on: true, kinds: ["friend"], timeZone: "UTC", quietHours, limit };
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
    const offset = begun + after - Date.now();
    installRuntimeClock(offsetClock(() => offset));
    const before = posts.length;
    await sweepNewsSignals(runtime, {
      reader: new PostgreSqlWorldOwnerReader(runtime),
      world: memberships,
      codeVersion: "test",
      keys: await WebCryptoKeyring.fromJson(keys),
      clientOrigins: new Set([ORIGIN]),
      async sender({ url, headers, body }) {
        expect(url).toBe(URL_);
        posts.push({ headers: { ...headers }, body });
        return { status: await receive(), body: "" };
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
    answers(by: typeof answer) {
      answer = by;
    },
    /** Answers each signal with a status. */
    receives(by: typeof receive) {
      receive = by;
    },
  };
}

it("tells the one registered storyteller once, in its player's morning", async () => {
  const town = await nightTown(2);
  const { world, call, ada, bo, teller, registered, sweep, say, decided } = town;
  let asked = 0;
  const { client, feed, register } = await teller(URL_);
  const handler = feed.createWebhookHandler();
  town.answers((request) => {
    asked += 1;
    return handler(request);
  });
  const elsewhere = await teller("https://elsewhere.example/news");
  await expect(elsewhere.register(ada.token)).rejects.toThrow();
  await expect(register("not-a-token")).rejects.toThrow();
  expect(asked).toBe(0);
  await register(ada.token);
  expect(asked).toBe(1);
  const handle = await registered();
  expect(handle).toMatch(/^sub_/u);
  // It goes away, and only its address is left to post to.
  await client.close();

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
  town.receives(async () => 503);
  const [lost] = await sweep(4 * HOUR);
  town.receives(async () => 200);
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
  town.answers(later.feed.createWebhookHandler());
  const subscription = await later.register(ada.token);
  expect(await registered()).toBe(handle);
  await subscription.cancel();
  expect(await registered()).toBe("");
}, 60_000);

it("keeps a registration and the news that waits through whatever changes meanwhile", async () => {
  const town = await nightTown(9);
  const { world, call, runtime, keyring, sql, ada, bo, begun, registered, sweep, say } = town;
  const { feed, register } = await town.teller(URL_);
  town.answers(feed.createWebhookHandler());
  await register(ada.token);
  const handle = await registered();

  // Ada can see Bo wave in the dark gallery, for the lamp she lit in the hall burns.
  const lit = await call("shared_attempt", { token: ada.token, text: "Light the lamp." });
  expect(lit.value.outcome, lit.text).toMatchObject({ status: "committed" });
  for (const { token } of [bo, ada])
    expect((await call("shared_go", { token, exit: "north" })).error).toBe(false);
  await call("shared_emote", { token: bo.token, text: "waves." });
  expect(await sweep(15 * MINUTE)).toEqual([]);
  const told =
    "SELECT string_agg(k, ',' ORDER BY k) FROM clockgrove.member_news_signals, jsonb_object_keys(told) k";
  expect(await sql(told)).toBe("friend");

  // A resident's later news joins it, and Ada then wants no more of residents: Bo's still goes, though
  // the keyring has a new key by then.
  const happenedAt = new Date().toISOString();
  await sql(
    `UPDATE clockgrove.member_news SET agreement = jsonb_set(agreement, '{kinds}', '["friend","resident"]')
      WHERE principal_id = (SELECT principal_id FROM clockgrove.member_news_places);
     UPDATE clockgrove.member_news_places SET waiting = waiting ||
       '${JSON.stringify({ resident: { eventId: "spoken", happenedAt } })}'`,
  );
  expect(await sweep(HOUR)).toEqual([]);
  expect(await sql(told)).toBe("friend,resident");
  await call("news", { token: ada.token, kinds: ["friend"] });
  const next = { next: Buffer.alloc(32, 9).toString("base64url") };
  const both = JSON.stringify({
    version: 1,
    current: "next",
    keys: { ...JSON.parse(keyring).keys, ...next },
  });
  expect(await sweep(2 * HOUR + 5 * MINUTE, both)).toHaveLength(1);

  // The old key can go. What comes while the told news is still fresh waits until it is not, and goes then.
  const alone = JSON.stringify({ version: 1, current: "next", keys: next });
  await sql(
    `UPDATE clockgrove.member_news_signals SET decided_at = decided_at - interval '73 hours'
      WHERE decision ->> 'status' = 'rejected';
     UPDATE clockgrove.member_news_signals SET told = jsonb_set(told, '{friend,happenedAt}',
       '"${new Date(begun - 20 * HOUR).toISOString()}"')`,
  );
  await say(bo.token, "The tide is in.");
  expect(await sweep(3 * HOUR, alone)).toEqual([]);
  expect(await sweep(5 * HOUR, alone)).toHaveLength(1);
  // Refusals older than any fresh news are let go with that decision.
  expect(await town.decided()).toBe("approved:allowed,approved:allowed");

  // It registers again while its address answers 410 to a post: that answer ends only the old one.
  await say(ada.token, "I am here.");
  await say(bo.token, "So am I.");
  town.receives(async () => {
    const again = await town.teller(URL_);
    town.answers(again.feed.createWebhookHandler());
    await again.register(ada.token);
    return 410;
  });
  expect(await sweep(6 * HOUR, both)).toHaveLength(1);
  expect(await registered()).toBe(handle);
  town.receives(async () => 200);
  expect(await sweep(6 * HOUR + MINUTE, both)).toHaveLength(1);

  // Registrations in another place of the world leave this one's news alone, the one too many included.
  const place =
    "SELECT space_id, looked_through FROM clockgrove.member_news_places WHERE space_id <> 'elsewhere'";
  const before = await sql(place);
  const copied = (table: string, ids: object) =>
    `INSERT INTO clockgrove.${table} SELECT (jsonb_populate_record(r, '${JSON.stringify({ space_id: "elsewhere", ...ids })}')).*
       FROM clockgrove.${table} r WHERE space_id = '${world.scope.spaceId}' AND world_id = '${world.scope.worldId}'`;
  const adaId = await sql("SELECT principal_id FROM clockgrove.member_news_places");
  await sql(
    `SET session_replication_role = replica; ${copied("partition_states", { partition_id: "elsewhere" })};
     ${copied("world_memberships", { membership_id: "elsewhere" })} AND principal_id = '${adaId}'`,
  );
  const { tenantId, worldId, timelineId } = world.scope;
  const authorization = {
    tenantId,
    principalId: adaId,
    privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
  } as unknown as RuntimeAuthorizationContext;
  const answers: unknown[] = [];
  for (let index = 1; index <= 8; index += 1) {
    const { rows } = await withClientTransaction(runtime, { authorization }, () =>
      runtime.query(
        "SELECT clockgrove.register_member_news_address($1, $2, $3, 'elsewhere', $4, $5, 'k.w.j') AS answer",
        [tenantId, worldId, timelineId, String(index).padStart(64, "0"), `sub_${index}`],
      ),
    );
    answers.push((rows[0] as { answer: string }).answer);
  }
  expect(answers).toEqual([...Array(7).fill("registered"), "full"]);
  expect(await sql(place)).toBe(before);
  await sql("UPDATE clockgrove.member_news_signals SET told = '{}'");
  await say(bo.token, "Look at the sea.");
  expect(await sweep(7 * HOUR, both)).toHaveLength(1);
}, 60_000);
