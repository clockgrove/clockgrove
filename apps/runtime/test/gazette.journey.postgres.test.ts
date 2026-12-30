// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 11
// test-claim: Private and shared guests read a finished day's paper, pack-named or default, as that
//   day's ranked public feed with names, hidden entities unnamed, and event ids that play_why and
//   shared_open resolve for a guest joining later, identical twice, and an unfinished day is
//   refused with its reason
import { createHash } from "node:crypto";
import { decodeWorldDayFeed } from "@clockgrove/contracts";
import { withClientTransaction } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import { lighthouseSource } from "../../../packages/simulator/test/fixtures/winnability.js";
import type { GuestEdition } from "../src/gazette.js";
import { guestWorlds, poster, type World } from "./guest-shared-world.js";

const citation = (id: string) => "perceived:" + createHash("sha256").update(id).digest("hex");

// A twenty-minute day: the local clock advance steps through every minute of it.
const DAY_MS = 1_200_000;
// The pack's rules make it rain on each choice the keeper makes, and they run between advances. How many
// advances a day takes depends on the machine, so without this the rain could fill the paper.
const short = { dayLengthMs: BigInt(DAY_MS), steadyWeather: true } as const;
const gazette = {
  name: "The Beacon Ledger",
  masthead: "Charts, weather and comings and goings on the point.",
};
async function refused(play: World, day: number, now: number) {
  const { error, value } = await play.call("gazette", { day });
  expect({ error, value }).toEqual({
    error: true,
    value: {
      ok: false,
      status: 409,
      error: "day_not_finished",
      reason: `Day ${day} has not finished; the world is on day ${now}.`,
    },
  });
}

type Published = {
  day?: number;
  events: {
    eventId: string;
    category: string;
    text: string;
    why: { causes: { eventId: string }[] };
  }[];
};

/** Each published event is one sentence of the edition item that cites it; its causes are cited too. */
function published(answer: Published, edition: GuestEdition) {
  const cited = new Set(answer.events.map(({ eventId }) => eventId));
  for (const event of answer.events) {
    const item = edition.items.find(({ eventIds }) => eventIds.includes(event.eventId));
    expect(item?.category).toBe(event.category);
    expect(item?.text).toContain(event.text);
    for (const cause of event.why.causes) expect(cause.eventId).not.toBe(event.eventId);
  }
  expect(cited.size).toBe(answer.events.length);
}

/**
 * The owner moves the paused clock into day 2, in as many advances as the route needs; an advance
 * to an absolute time may be repeated after a 503.
 */
async function intoDayTwo({ world }: World) {
  const post = poster(world.origin);
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await post(
      "/v1/runtime/clock/advance",
      { ...world.scope, throughMs: DAY_MS + 1 },
      world.owner.credential,
    );
    const body = (await response.json()) as { complete?: boolean };
    if (response.status === 503) continue;
    expect(response.status).toBe(200);
    if (body.complete) return;
  }
  throw new Error("the clock advance did not complete");
}

it("prints a finished day's paper from its public feed to private and shared guests, the same twice, refusing an unfinished day", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  let policy:
    | { spaces: { id: string; name: string }[]; entities: { id: string; name: string }[] }
    | undefined;
  await lighthouseSource((value) => {
    policy = value as unknown as typeof policy;
    return value;
  });
  // The private world's keeper is discovered by listening: unknown to the paper by name or id.
  const entities = policy!.entities.map((entity) =>
    entity.id === "beacon.master" ? { ...entity, discoverBy: "listen" } : entity,
  );
  const [shared, alone] = await Promise.all([
    start("shared", true, undefined, { policy: { gazette }, ...short }),
    start("alone", true, undefined, { policy: { entities, livingOnly: true }, ...short }),
  ]);
  const named = new Map([...policy!.spaces, ...policy!.entities].map(({ id, name }) => [id, name]));
  const tool = (await shared.client.listTools()).tools.find(({ name }) => name === "gazette");
  expect(tool?.description).toMatch(
    /short headlines and stories.*items only.*narrator style.*add no fact/,
  );

  await shared.call("shared_join");
  const begun = await alone.call("play_start");
  expect(begun.error).toBe(false);
  const { world, token } = begun.value as { world: { worldId: string }; token: string };
  expect(world.worldId).not.toBe(alone.world.scope.worldId);
  await Promise.all([refused(shared, 1, 1), refused(alone, 1, 1)]);
  await Promise.all([intoDayTwo(shared), intoDayTwo(alone)]);

  const first = await shared.call("gazette", { day: 1 });
  expect(first.error).toBe(false);
  const edition = first.value as GuestEdition;
  expect(edition.paper).toEqual(gazette);
  expect(edition.day).toBe(1);

  const { origin, scope, owner } = shared.world;
  const post = poster(origin);
  const read = await post(
    "/v1/runtime/world-day-feed",
    { version: 1, ...scope, day: "1" },
    owner.credential,
  );
  expect(read.status).toBe(200);
  const feed = decodeWorldDayFeed(await read.json());
  expect(feed.dayLengthMs).toBe(String(DAY_MS));
  expect(feed.feed.length).toBeGreaterThan(0);
  expect(edition.items.map(({ names: _names, ...item }) => item)).toEqual(
    feed.feed.slice(0, 10).map((item, index) => ({
      rank: index + 1,
      category: item.category,
      text: item.text,
      eventIds: item.sourceEventIds.map(citation),
    })),
  );
  for (const item of edition.items) {
    expect(item.text.length).toBeGreaterThan(0);
    expect(item.eventIds.length).toBeGreaterThan(0);
    for (const { id, name } of item.names) {
      expect(item.text).toContain(id);
      expect(name).toBe(named.get(id));
    }
  }
  expect(edition.items.flatMap(({ names }) => names)).toContainEqual({
    id: "beacon.master",
    name: "Keeper",
  });

  const cited = feed.feed.slice(0, 10).flatMap((item) => item.sourceEventIds);
  // Read as the owner with every privacy category allowed, so a private row would show its class.
  const sql = shared.fixture!.runtime;
  const allowed = ["public_scene", "private_cognition", "conversation", "operator_evidence"];
  const rows = await withClientTransaction(sql, {}, async () => {
    await sql.query("SELECT set_config('app.tenant_id', $1, true)", [scope.tenantId]);
    await sql.query("SELECT set_config('app.principal_id', $1, true)", [owner.principalId]);
    await sql.query("SELECT set_config('app.privacy_ceiling', $1, true)", [
      JSON.stringify({ version: 1, allowedCategories: allowed }),
    ]);
    return sql.query(
      "SELECT event_id, privacy_class, simulation_time::text AS at FROM clockgrove.events WHERE event_id = ANY($1::text[])",
      [cited],
    );
  });
  expect(new Set(rows.rows.map((row) => (row as { event_id: string }).event_id))).toEqual(
    new Set(cited),
  );
  for (const row of rows.rows as { privacy_class: string; at: string }[]) {
    expect(row.privacy_class).toBe("public_scene");
    expect(BigInt(row.at as string)).toBeGreaterThanOrEqual(0n);
    expect(BigInt(row.at as string)).toBeLessThan(BigInt(DAY_MS));
  }
  const why = await post(
    "/v1/runtime/why",
    { version: 1, ...scope, eventId: cited[0] },
    owner.credential,
  );
  expect(why.status).toBe(200);

  expect((await shared.call("gazette", { day: 1 })).text).toBe(first.text);
  await refused(shared, 2, 2);

  // A guest joining on day 2 perceived nothing of day 1; the paper's citations still open with it.
  const late = (await shared.call("shared_join")).value as { token: string };
  const lead = edition.items[0]!;
  const open = (args: Record<string, unknown>) =>
    shared.call("shared_open", { token: late.token, eventIds: lead.eventIds, ...args });
  expect((await open({})).value).toEqual({
    events: [],
    unknown: true,
    unknownEventIndexes: lead.eventIds.map((_, index) => index),
  });
  const opened = (await open({ day: 1 })).value as Published;
  expect(opened.events.map(({ eventId }) => eventId)).toEqual([...new Set(lead.eventIds)]);
  published(opened, edition);
  expect((await open({ day: 2 })).value).toMatchObject({ status: 409, error: "day_not_finished" });

  const own = await alone.call("gazette", { day: 1 });
  const { worldId } = alone.world.scope;
  expect(own.error).toBe(false);
  const paper = own.value as GuestEdition;
  expect(paper.items.length).toBeGreaterThan(0);
  expect(paper).toMatchObject({
    day: 1,
    paper: {
      name: `The ${worldId} Gazette`,
      masthead: `Public news of ${worldId}, one in-world day at a time.`,
    },
  });
  // The hidden keeper is "something" in the paper: same ranking and citations as the day feed.
  const ownFeed = decodeWorldDayFeed(
    await (
      await poster(alone.world.origin)(
        "/v1/runtime/world-day-feed",
        { version: 1, ...alone.world.scope, day: "1" },
        alone.world.owner.credential,
      )
    ).json(),
  );
  expect(paper.items.map(({ rank, category, eventIds }) => ({ rank, category, eventIds }))).toEqual(
    ownFeed.feed.slice(0, 10).map((item, index) => ({
      rank: index + 1,
      category: item.category,
      eventIds: item.sourceEventIds.map(citation),
    })),
  );
  const keeper = ownFeed.feed.slice(0, 10).filter(({ text }) => text.includes("beacon.master"));
  expect(keeper.length).toBeGreaterThan(0);
  for (const item of paper.items) {
    expect(item.text).not.toMatch(/beacon\.master|Keeper/);
    expect(item.names.map(({ id }) => id)).not.toContain("beacon.master");
  }
  expect(paper.items.some(({ text }) => /\b[Ss]omething\b/.test(text))).toBe(true);
  // A private player passes the same citations to why.
  const cites = paper.items.flatMap(({ eventIds }) => eventIds);
  const whyOf = (day: number) => alone.call("play_why", { token, eventIds: cites, day });
  const explanation = await whyOf(1);
  expect(explanation.error, JSON.stringify(explanation.value)).toBe(false);
  const explained = explanation.value as Published;
  expect(explained.events.map(({ eventId }) => eventId)).toEqual([...new Set(cites)]);
  // play_why returns the events alone. Their ids above must match the day-one edition.
  published(explained, paper);
  for (const { text } of explained.events) expect(text).not.toMatch(/beacon\.master|Keeper/);
  expect(await whyOf(2)).toMatchObject({ error: true, value: { error: "day_not_finished" } });
});
