// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 20
// test-claim: A guest agrees over /mcp to be told of news in a town or a private world, under the engine's
//   delivery policy; their zone and handle stay out of the journal and others' answers, and go with
//   their membership.
import type { RuntimeAuthorizationContext } from "@clockgrove/application";
import { expect, it, onTestFinished } from "vitest";
import { installRuntimeClock, offsetClock } from "../src/clock.js";
import { signalWorldNews } from "../src/world-news.js";
import { offeredWorldNews, type WorldNewsKind } from "../src/world-news-kinds.js";
import { worldDatabase } from "./admin-sql.js";
import { guestWorlds } from "./guest-shared-world.js";

const ZONE = "Pacific/Chatham";
const HANDLE = "+15550100@any-app.example";
type Body = Record<string, unknown>;

it("keeps one agreement for each member and world beside the world, and decides every signal by it", async () => {
  onTestFinished(() => installRuntimeClock(undefined));
  const start = await guestWorlds(onTestFinished);
  const { world, call, fixture } = await start("town", true, undefined, { time: "either" });
  const runtime = fixture!.runtime;
  const sql = await worldDatabase(runtime);
  const news = async (token: string, change: Body = {}) =>
    (await call("news", { token, ...change })).value;
  const join = async () => (await call("shared_join")).value as { token: string };
  const { token: ada } = await join();
  const { token: bo } = await join();

  // Off until she turns it on, and the world says which kinds it has.
  const friend = {
    kind: "friend",
    description: "Someone you share this world with did something.",
    staleAfterHours: 24,
  };
  const offered = [
    friend,
    { kind: "speech", description: "Someone spoke within your hearing.", staleAfterHours: 24 },
    { kind: "visitor", description: "Someone arrived or left.", staleAfterHours: 24 },
    { kind: "act", description: "Someone acted or asked for help.", staleAfterHours: 24 },
  ];
  const none = { on: false, kinds: [], timeZone: null, quietHours: null, limit: 14, handle: null };
  expect(await news(ada)).toEqual({ ...none, used: 0, offered });
  // Each kind is offered where the rule it comes from applies.
  expect(
    offeredWorldNews({
      others: true,
      games: true,
      turns: true,
      asks: true,
      lapses: true,
      residents: true,
    }),
  ).toEqual(["turn", "skip", "friend", "resident", "claim", "speech", "visitor", "act", "outcome"]);
  expect(offeredWorldNews({ lapses: true })).toEqual(["claim"]);

  const refused = async (change: Body) => {
    const { error, reason } = await news(ada, change);
    expect(error).toBe("news-refused");
    return reason;
  };
  const quietHours = { startMinute: 1320, endMinute: 420 };
  expect(await refused({ on: true })).toBe("Choose at least one kind of news.");
  expect(await refused({ kinds: ["turn"] })).toBe(
    "This world offers these kinds of news: friend, speech, visitor, act.",
  );
  expect(await refused({ quietHours })).toBe("Quiet hours need your time zone.");
  expect(await news(ada, { handle: "+4111111111111111@any-app.example" })).toMatchObject({
    status: 422,
    error: "sensitive-text",
    category: "payment-card",
  });
  const agreed = { on: true, kinds: ["friend"], timeZone: ZONE, quietHours, limit: 2 };
  const kept = { ...agreed, handle: HANDLE, used: 0, offered };
  expect(await news(ada, { ...agreed, handle: HANDLE })).toEqual(kept);

  // The engine's policy decides. Chatham is UTC+13:45 in January: 08:15 UTC is 22:00 there.
  const adaId = await sql(
    `SELECT principal_id FROM clockgrove.member_news WHERE agreement ->> 'handle' = '${HANDLE}'`,
  );
  const at = (time: string) => {
    const offset = Date.parse(time) - Date.now();
    installRuntimeClock(offsetClock(() => offset));
  };
  let happened = new Date("2027-01-10T08:00:00Z");
  const signal = async (
    principalId: string,
    eventId: string,
    kind: WorldNewsKind = "friend",
    scope = world.scope,
  ) => {
    const { tenantId } = world.scope;
    const authorization = {
      tenantId,
      principalId,
      privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
    } as unknown as RuntimeAuthorizationContext;
    const told = await signalWorldNews(
      runtime,
      authorization,
      scope as never,
      kind,
      eventId,
      happened,
    );
    return [told.status, told.reason, told.disposition, told.handle];
  };
  // With nothing registered for her in the place, nothing would be sent, so nothing is used up.
  at("2027-01-10T08:15:00Z");
  expect((await signal(adaId, "nowhere"))[0]).toBe("delayed");
  expect(await news(ada)).toEqual(kept);
  const { tenantId, worldId, timelineId, spaceId } = world.scope;
  await sql(
    `INSERT INTO clockgrove.member_news_places (tenant_id, world_id, timeline_id, principal_id, space_id, looked_through)
       VALUES ('${tenantId}', '${worldId}', '${timelineId}', '${adaId}', '${spaceId}', 0)`,
  );
  // Turning news off lets go of what waits, so she may then allow less.
  for (const event of ["let go", "this too"])
    expect((await signal(adaId, event))[0]).toBe("delayed");
  expect(await news(ada)).toMatchObject({ used: 2 });
  expect(await news(ada, { on: false })).toMatchObject({ used: 0 });
  expect(await news(ada, { limit: 1 })).toMatchObject({ limit: 1 });
  expect(await news(ada, agreed)).toEqual(kept);
  at("2027-01-10T08:14:00Z");
  expect(await signal(adaId, "one")).toEqual(["approved", "allowed", "recorded", HANDLE]);
  expect(await signal(adaId, "one")).toEqual(["approved", "allowed", "deduplicated", HANDLE]);
  expect((await signal(adaId, "unchosen", "claim"))[1]).toBe("consent_required");
  at("2027-01-10T08:15:00Z");
  expect(await signal(adaId, "two")).toEqual(["delayed", "quiet_hours", "recorded", null]);
  expect((await signal(adaId, "three"))[1]).toBe("budget_exhausted");
  expect(await refused({ limit: 1 })).toContain("This world has already sent or is holding 2");
  // The same choices again change nothing, so what waits still goes out once her night ends.
  expect(await news(ada, agreed)).toEqual({ ...kept, used: 2 });
  at("2027-01-10T17:15:00Z");
  expect(await signal(adaId, "two")).toEqual(["approved", "allowed", "recorded", HANDLE]);

  // News of the day before is not told, though nothing else stands against it.
  happened = new Date("2027-01-09T17:15:00Z");
  expect((await signal(adaId, "old"))[1]).toBe("stale");

  // Ada plays on. Her zone and handle are in her own agreement and nowhere else.
  await call("shared_say", { token: ada, text: "Good night." });
  const others = [];
  for (const tool of ["news", "shared_wait", "shared_look", "shared_plot"])
    others.push((await call(tool, { token: bo })).text);
  expect(JSON.parse(others[0]!)).toEqual({ ...none, used: 0, offered });
  expect(others.join()).toContain("Good night.");
  const tables = (
    await sql(
      `SELECT format('%I.%I', schemaname, tablename) FROM pg_tables
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`,
    )
  ).split("\n");
  // A bytea column renders as hex in a row's text.
  const holding = async (words: string) =>
    (
      await sql(
        tables
          .map(
            (table) => `SELECT '${table}' WHERE EXISTS (SELECT FROM ${table} r
              WHERE r::text LIKE ANY ('{%${words}%,%${Buffer.from(words).toString("hex")}%}'))`,
          )
          .join(" UNION ALL "),
      )
    ).split("\n");
  expect(await holding("Good night.")).toContain("clockgrove.journal_events");
  for (const planted of [ZONE, HANDLE]) {
    expect(others.join()).not.toContain(planted);
    expect(await holding(planted)).toEqual(["clockgrove.member_news"]);
  }

  // A private world has an agreement of its own, by the same tool; a world for one has no friends in it.
  const own = (await call("start_world", { token: ada, key: "ours", time: "play" })).value;
  const privateDefaults = {
    ...none,
    used: 0,
    offered: [
      {
        kind: "skip",
        description:
          "The others wait for your word: to skip ahead, take something back or start over.",
        staleAfterHours: 24,
      },
      ...offered,
    ],
  };
  expect(await news(own.token)).toEqual(privateDefaults);
  const alone = (await call("start_world", { token: bo, key: "mine", entry: "one" })).value;
  expect((await news(alone.token)).offered).toEqual([]);
  expect((await news(alone.token, { on: true, kinds: ["friend"] })).reason).toBe(
    "This world has no news to send you while you are away.",
  );
  // Whoever watches may agree too, and keeps it when an invitation to play makes them a player.
  const watch = (await call("invite_to_world", { token: own.token, kind: "watch" })).value;
  const enter = async (invitation: string) =>
    (await call("enter_world", { token: bo, invitation })).value;
  const watching = await enter(watch.invitation);
  expect(watching.as).toBe("watch");
  const choice = { on: true, kinds: ["friend"], timeZone: "Europe/Paris" };
  await news(watching.token, choice);
  const playing = await enter(own.invitation);
  expect(playing.as).toBe("play");
  expect(await news(playing.token)).toMatchObject(choice);
  expect((await news(bo)).on).toBe(false);

  // Leaving keeps a membership, and what goes with it; its end takes the agreement and its signals.
  await call("shared_leave", { token: ada });
  expect(await news(ada)).toMatchObject(agreed);
  const mine = `principal_id = '${adaId}' AND world_id = '${world.scope.worldId}'`;
  const left = () =>
    sql(`SELECT (SELECT count(*) FROM clockgrove.member_news WHERE ${mine}),
      (SELECT count(*) FROM clockgrove.member_news_signals WHERE ${mine})`);
  expect(await left()).toBe("1|2");
  await sql(`UPDATE clockgrove.world_memberships SET revoked_at = now() WHERE ${mine}`);
  expect(await left()).toBe("0|0");
  expect(await news(ada)).toMatchObject({ status: 403 });
  expect((await signal(adaId, "one"))[1]).toBe("consent_required");
  expect(await news(playing.token)).toMatchObject(choice);

  // In the private world Bo can step out or give up the right to return.
  const { token, world: scope } = playing;
  const privateChoice = { ...agreed, handle: HANDLE };
  expect(await news(token, privateChoice)).toMatchObject(privateChoice);
  const boId = await sql(`SELECT principal_id FROM clockgrove.member_news
    WHERE world_id = '${scope.worldId}' AND agreement ->> 'handle' = '${HANDLE}'`);
  const theirs = `principal_id = '${boId}' AND world_id = '${scope.worldId}'`;
  await sql(`INSERT INTO clockgrove.member_news_places
    (tenant_id, world_id, timeline_id, principal_id, space_id, looked_through)
    VALUES ('${tenantId}', '${scope.worldId}', '${scope.timelineId}', '${boId}', '${scope.spaceId}', 0)`);
  await sql(`INSERT INTO clockgrove.member_news_addresses
    (tenant_id, world_id, timeline_id, principal_id, space_id, address, subscription_id, sealed)
    SELECT tenant_id, world_id, timeline_id, principal_id, space_id, repeat('a',64), 'storyteller', 'sealed'
    FROM clockgrove.member_news_places WHERE ${theirs}`);
  happened = new Date("2027-01-10T08:00:00Z");
  at("2027-01-10T08:14:00Z");
  expect((await signal(boId, "sent", "friend", scope))[0]).toBe("approved");
  await sql(`UPDATE clockgrove.member_news_signals SET delivered_at = now() WHERE ${theirs}`);
  at("2027-01-10T08:15:00Z");
  expect((await signal(boId, "waiting", "friend", scope))[0]).toBe("delayed");
  const remaining = () =>
    sql(`SELECT
    (SELECT count(*) FROM clockgrove.member_news WHERE ${theirs}),
    (SELECT count(*) FROM clockgrove.member_news_places WHERE ${theirs}),
    (SELECT count(*) FROM clockgrove.member_news_addresses WHERE ${theirs}),
    (SELECT count(*) FROM clockgrove.member_news_signals WHERE ${theirs}),
    (SELECT count(*) FROM clockgrove.member_news_signals WHERE ${theirs} AND delivered_at IS NOT NULL)`);
  expect((await call("shared_leave", { token, stepOut: true })).value.outcome.status).toBe(
    "committed",
  );
  expect(await news(token)).toMatchObject({ ...privateChoice, used: 2 });
  expect(await remaining()).toBe("1|1|1|2|1");
  expect((await call("shared_leave", { token, permanent: true })).value.outcome.status).toBe(
    "committed",
  );
  expect(await remaining()).toBe("0|0|0|0|0");
  expect((await signal(boId, "sent", "friend", scope))[1]).toBe("consent_required");
  for (const planted of [ZONE, HANDLE]) expect(await holding(planted)).toEqual([""]);
});
