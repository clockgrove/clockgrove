// test-tier: 1
// test-seconds: 40
// test-claim: In a town, a recorded holdings playtest passes with its own inputs; a hand and a role are
//  dealt to their holder alone, marked private in their answers and found in no other guest's, no
//  model prompt, no gazette and no public row; and the owner reads every hand on record, afresh each
//  time, and nothing once they may not. The longest deal is told within a scene caption.
// test-reason: Only the served world shows every place a hidden piece could leak to.
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodeCanonicalNode } from "@clockgrove/application";
import { encodeCanonicalNode } from "@clockgrove/contracts";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { PLANTED, playtest } from "../../../packages/simulator/test/fixtures/holdings-playtest.js";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { localWorldSource } from "../local/world-pack.js";
import { guestScope, poster } from "./guest-shared-world.js";
import { growersModel, HOUR, serving, wickerfold } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

const DAY_MS = 1_200_000;
/** The planted card and the roles, by name or id, wherever they are written. */
const SECRET = /PLANTED-HOLDING-9Z|(?<=")planted(?=\\*")|SECRET-ROLE-\w+|secret-\w+/gu;
const role = (id: string) => ({
  id: `secret-${id}`,
  name: `SECRET-ROLE-${id}`,
  description: `Only you know: SECRET-ROLE-${id}.`,
});
const ended = { result: "neither" };
const HOLDINGS = [
  {
    id: "hand",
    stream: "weather",
    ...playtest.holdings,
    pieces: playtest.holdings.pieces.map((piece) => ({ ...piece, article: "the" })),
  },
  {
    id: "role",
    stream: "weather",
    pieces: ["wolf", "seer", "miller"].map(role),
    deal: 1,
    outside: "nothing",
    game: "moot",
  },
  // The largest deal a pack may declare, longer by name than a scene caption.
  {
    id: "names",
    stream: "weather",
    pieces: Array.from({ length: 64 }, (_, at) => ({
      id: `name-${at}`,
      article: "a",
      name: `Name ${at} `.padEnd(64, "x"),
    })),
    deal: 64,
    outside: "nothing",
    game: "solo",
  },
];
const GAMES = [
  {
    id: "moot",
    name: "Moot",
    about: "Who is who?",
    players: { min: 2, max: 2 },
    start: { on: "players" },
    endings: [
      {
        id: "dusk",
        name: "Dusk",
        how: "A thousand hours pass, or a hidden thing is out.",
        says: "Dusk falls on the moot.",
        // Asked of the planted card, which no player may read here.
        when: {
          is: "all",
          of: [
            { is: "elapsed", ms: 1000 * HOUR },
            { is: "not", of: { is: "player-holds-piece", piece: "planted" } },
          ],
        },
        ...ended,
      },
    ],
  },
  {
    id: "solo",
    name: "Solo",
    about: "A long list.",
    players: { min: 1, max: 1 },
    start: { on: "players" },
    endings: [
      {
        id: "late",
        name: "Late",
        how: "A thousand hours pass.",
        says: "It is late.",
        when: { is: "elapsed", ms: 1000 * HOUR },
        ...ended,
      },
    ],
  },
];

/** Wickerfold, whose visitors hold cards and whose moot deals roles, written under `directory`. */
async function holdingsPack(directory: string) {
  const pack = path.join(directory, "pack");
  await cp(wickerfold, pack, { recursive: true });
  const read = async (name: string) =>
    decodeResource(await readFile(path.join(pack, name)), name) as any;
  const write = async (name: string, value: unknown) => {
    const bytes = encodeResource(value);
    await writeFile(path.join(pack, name), bytes);
    return sha256Hex(bytes);
  };
  const manifest = await read("manifest.json");
  const change = async (id: string, file: string, changed: (policy: any) => object) => {
    const name = `resources/policies/${file}.json`;
    const policy = manifest.policies.find((item: { id: string }) => item.id === id);
    policy.sha256 = await write(name, changed(await read(name)));
  };
  const gazette = { name: "The Wickerfold Leaf", masthead: "All that the green saw." };
  await change("wick.visitors", "visitors", (policy) => ({
    ...policy,
    holdings: HOLDINGS,
    games: GAMES,
    gazette,
    notebook: true,
  }));
  // A short day, which its growers' working hours would not fit.
  await change("wick.behavior", "behavior", (behavior) => {
    const { environment, utility } = behavior.policy;
    environment.dayLengthMs = BigInt(DAY_MS);
    environment.phases = [{ ...environment.phases[1], startMs: 0n }];
    delete utility.work;
    return behavior;
  });
  await write("manifest.json", manifest);
  // The seeding the pack's changed files give.
  await write("manifest.json", (await localWorldSource(pack, "holdings")).manifest);
  return pack;
}

type Guest = { readonly token: string; readonly personaId: string };
type Piece = { readonly id: string; readonly name: string; readonly private?: true };
type Item = { readonly private?: true; readonly text?: string; readonly eventIds: string[] };

it("shows a hand and a role to their holder alone, and to the owner on record", {
  timeout: 300_000,
}, async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "holdings-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const prompts: string[] = [];
  const model = await growersModel((_asked, prompt) => {
    prompts.push(prompt);
    return { reply: "Cards? I keep to my beds.", command: null };
  }, onTestFinished);
  const workerScript = bundleLocalWorker(directory);
  const pack = await holdingsPack(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, pack, path.join(directory, "g"), model.origin);
    const sql = truthOf(fixture);
    await serve("provision", async (world, call) => {
      const cite = world.expectedCitation;
      const post = poster(world.origin);
      /** Everything each guest was ever answered, by their token. */
      const answers = new Map<string, unknown[]>();
      const ask = async (who: Guest, tool: string, args: object = {}) => {
        const { value } = await call(tool, { token: who.token, ...args });
        answers.set(who.token, [...(answers.get(who.token) ?? []), value]);
        return value;
      };
      const join = async () => {
        const { value } = await call("play_join");
        answers.set(value.token, [value]);
        return value as Guest;
      };
      const [ada, bo, cal] = [await join(), await join(), await join()];
      const nameOf = ({ personaId }: Guest) =>
        `Guest ${personaId.slice("persona-guest-".length, "persona-guest-".length + 6)}`;
      const holding = async (who: Guest) =>
        (await ask(who, "scene")).holding as {
          pieces: Piece[];
          others?: { id: string; name: string; count: number }[];
        };
      const told = async (who: Guest) => {
        const { items, perceived } = await ask(who, "wait");
        // The plain text, which has no mark, tells nothing that is for one player alone.
        const open = (items as Item[]).filter(({ text, private: alone }) => text && !alone);
        expect(perceived).toEqual(open.map(({ text }) => text));
        return (items as Item[]).filter(({ text }) =>
          /piece|dealt|showed|passed|played/u.test(text ?? ""),
        );
      };
      const act = async (
        who: Guest,
        { kind, ...args }: { kind: string; [field: string]: unknown },
      ) => (await ask(who, "action", { kind, ...args })).outcome;
      const done = { status: "committed" };

      // Each is dealt their own two, marked as theirs alone, and is told only how many the others hold.
      const hands = [await holding(ada), await holding(bo), await holding(cal)];
      expect(new Set(hands.flatMap(({ pieces }) => pieces.map(({ id }) => id))).size).toBe(6);
      expect(hands.flatMap(({ pieces }) => pieces)).toEqual(
        Array.from({ length: 6 }, () => expect.objectContaining({ private: true })),
      );
      const others = (counts: [Guest, number][]) =>
        expect.arrayContaining(
          counts.map(([who, count]) => ({ id: who.personaId, name: nameOf(who), count })),
        );
      expect(hands[2]!.others).toEqual(others([[ada, 2], [bo, 2]])); // biome-ignore format: a row
      for (const who of [ada, bo, cal]) await told(who);

      // The recorded playtest, its inputs as they were.
      const [first, second] = hands[0]!.pieces as [Piece, Piece];
      const names = [first.name, second.name] as const;
      const [show, pass, play] = playtest.acts([first.id, second.id], bo.personaId);
      expect(await act(ada, show)).toMatchObject({
        ...done,
        text: `You showed the ${first.name} to ${nameOf(bo)}.`,
      });
      expect((await holding(ada)).pieces).toEqual([first, second]);
      expect(await act(ada, pass)).toMatchObject({
        ...done,
        text: `You passed the ${second.name} to ${nameOf(bo)}.`,
      });
      expect((await holding(ada)).pieces).toEqual([first]);
      expect(await act(ada, play)).toMatchObject({
        ...done,
        text: `You played the ${first.name}.`,
      });
      expect((await holding(ada)).pieces).toEqual([]);
      const news = playtest.told(names, nameOf(ada), nameOf(bo));
      const heard = { bo: await told(bo), cal: await told(cal) };
      expect(heard.bo.map(({ text, private: alone }) => [text, alone])).toEqual([
        ...news.bo.map((text) => [text, true]),
        [news.all, undefined],
      ]);
      expect(heard.cal.map(({ text, private: alone }) => [text, alone])).toEqual(
        [...news.cal, news.all].map((text) => [text, undefined]),
      );
      // Their notebooks keep the same, by whom, with the same mark.
      const noted = async (who: Guest) =>
        (await ask(who, "play_notebook", { about: ada.personaId })).entries
          .filter(({ text }: Item) => /showed|passed|played/u.test(text ?? ""))
          .map(({ text, private: alone }: Item) => [text, alone]);
      expect(await noted(bo)).toEqual(heard.bo.map(({ text, private: alone }) => [text, alone]));
      expect(await noted(cal)).toEqual(heard.cal.map(({ text }) => [text, undefined]));
      expect(await noted(ada)).toEqual([]);
      const dealt = (await ask(cal, "play_notebook")).entries.filter(({ text }: Item) =>
        text?.startsWith("You are dealt"),
      );
      expect(dealt).toMatchObject([{ kind: "perceived", private: true }]);
      expect((await holding(bo)).pieces).toContainEqual(second);
      expect((await holding(cal)).others).toEqual(others([[bo, 3]]));
      const { code, reason } = playtest.refusal;
      const refusal = { status: "refused", code, reason };
      const others3 = (await holding(bo)).pieces;
      expect(await act(ada, play)).toMatchObject(refusal);
      expect(await act(ada, { ...play, pieceId: others3[0]!.id })).toMatchObject(refusal);
      expect(await act(ada, { ...show, pieceId: "nothing" })).toMatchObject(refusal);
      // Opened again, what one was shown is still theirs alone, and an onlooker's id opens no more.
      const opened = await ask(bo, "play_why", { eventIds: heard.bo[0]!.eventIds });
      expect(opened.events).toMatchObject([{ private: true, text: news.bo[0] }]);
      const looked = await ask(cal, "play_why", { eventIds: heard.bo[0]!.eventIds });
      expect(looked.events).toMatchObject([{ text: news.cal[0] }]);
      const kept = [second, ...others3].filter(({ id }) => id !== first.id);
      const calKnows = JSON.stringify(answers.get(cal.token));
      for (const { id, name } of kept) {
        expect(calKnows).not.toContain(`"${id}"`);
        expect(calKnows).not.toContain(name);
      }

      // A moot deals its two players a role each; nobody else can tell that they have one.
      expect(await act(ada, { kind: "game-start", game: "moot" })).toMatchObject(done);
      const { playing } = await ask(ada, "play_games");
      expect(playing[0].endsWhen[0].when).toEqual({
        is: "all",
        of: [
          { is: "elapsed", ms: 1000 * HOUR },
          { is: "not", of: { is: "player-holds-piece" } },
        ],
      });
      const gameId = playing[0].id;
      const invite = { kind: "game-invite", gameId, personaId: bo.personaId };
      expect(await act(ada, invite)).toMatchObject(done);
      expect(await act(bo, { kind: "game-join", gameId })).toMatchObject(done);
      const roleOf = async (who: Guest) =>
        (await holding(who)).pieces.find(({ id }) => id.startsWith("secret-"));
      const [wolf, seer] = [(await roleOf(ada))!, (await roleOf(bo))!];
      expect([wolf.private, seer.private, await roleOf(cal)]).toEqual([true, true, undefined]);
      expect(wolf.id).not.toBe(seer.id);

      // Everyone looks, waits, talks and asks everywhere a guest can, a finished day's paper included.
      const scope = await guestScope(world.origin, ada.token);
      const advanced = { ...scope, throughMs: DAY_MS + 1 };
      const advance = async () => {
        const path = new URL(world.clock.advance).pathname;
        const response = await post(path, advanced, world.owner.credential);
        return ((await response.json()) as { complete?: boolean }).complete === true;
      };
      await expect.poll(advance, { timeout: 60_000 }).toBe(true);
      const found = (value: unknown) =>
        [...new Set(JSON.stringify(value).match(SECRET) ?? [])].sort();
      for (const who of [ada, bo, cal]) {
        for (const tool of ["scene", "wait", "play_games", "provenance", "play_notebook"])
          await ask(who, tool);
        const text = "Who holds what?";
        const talk = await ask(who, "talk", { personId: "wick.bettany", text });
        expect(talk.outcome.status).toBe("committed");
      }
      const paper = await call("gazette", { day: 1 });
      expect([paper.error, found(paper.value)]).toEqual([false, []]);
      const reads = async (token: string, paths: Record<string, object>, status = 200) => {
        for (const [name, more] of Object.entries(paths)) {
          const body = { version: 1, ...scope, ...more };
          const response = await post(`/v1/runtime/${name}`, body, token);
          const answer = await response.text();
          expect([name, response.status, found(answer)]).toEqual([name, status, []]);
        }
      };
      const [citation] = heard.cal[0]!.eventIds as [string];
      const shown = (await sql("SELECT event_id FROM clockgrove.events"))
        .split("\n")
        .find((id) => cite(id) === citation)!;
      expect(shown).toMatch(/:event:\d+$/u);
      const page = { name: "visitor.place", cursor: null, maxEvents: 100 };
      await reads(cal.token, {
        "visitors/look": {},
        "visitors/context": {},
        "visitors/map": {},
        "visitors/events": { scope: { version: 1, ...scope }, ...page },
        "visitors/games": {},
      });
      await reads(world.owner.credential, {
        scene: {},
        "world-day-feed": { day: "1" },
        why: { eventId: shown.replace(/\d+$/u, "0") },
      });
      // Of the private event itself there is nothing to ask why.
      await reads(world.owner.credential, { why: { eventId: shown } }, 404);
      const ofRole = ({ id, name }: Piece) => [id, name];
      expect(found(answers.get(ada.token))).toEqual(ofRole(wolf).sort());
      expect(found(answers.get(bo.token))).toEqual([PLANTED, "planted", ...ofRole(seer)].sort());
      expect(found(answers.get(cal.token))).toEqual([]);
      expect(prompts.length).toBeGreaterThanOrEqual(3);
      expect(found(prompts)).toEqual([]);

      // A deal too long to tell in one scene caption names what fits, and says how many more there are.
      expect(await act(cal, { kind: "game-start", game: "solo" })).toMatchObject(done);
      await ask(cal, "wait");
      // Whichever answer came first told it.
      const caption = (answers.get(cal.token) as { items?: Item[] }[])
        .flatMap(({ items }) => items ?? [])
        .findLast(({ text }) => text?.startsWith("You are dealt"))?.text;
      expect(caption).toMatch(/^You are dealt a Name \d+ x+, .+x and \d more\.$/u);
      expect(caption!.length).toBeLessThanOrEqual(4096);
      expect(caption!.match(/a Name/gu)!.length + Number(/(\d+) more/u.exec(caption!)![1])).toBe(
        64,
      );

      // The owner's own command reads every hand and pile, and the journal says that they did.
      const issuedAt = new Date().toISOString();
      const command = async (
        credential: string,
        type: string,
        commandId: string = crypto.randomUUID(),
      ) => {
        const { spaceId: _space, ...target } = scope as typeof world.scope;
        const body = {
          schemaVersion: 1,
          commandId,
          type,
          target: { version: 1, ...target, kind: "world", id: target.worldId },
          expected: {},
          issuedAt,
          context: { version: 1, correlationId: commandId, requestId: commandId },
          attribution: { effectiveActorId: world.owner.principalId, causalRootActionId: commandId },
          payload: { schemaVersion: 1 },
        };
        const [routingEpoch, authorityEpoch] = ["1", "1"];
        const response = await post(
          "/v1/runtime/commands",
          {
            ...{ schemaVersion: 1, ...scope, routingEpoch, authorityEpoch },
            command: encodeCanonicalNode(body as never),
          },
          credential,
        );
        return { commandId, status: response.status, text: await response.text() };
      };
      const refused = await command(cal.token, "ReadHoldings");
      expect([refused.status, found(refused.text)]).toEqual([403, []]);
      // Another member who may inspect the world is not its owner.
      await sql(`UPDATE clockgrove.world_memberships
        SET grants=array_append(grants,'runtime:world-inspect'),
          privacy_ceiling='{"version":1,"allowedCategories":["public_scene","operator_evidence"]}'
        WHERE principal_id='${world.player.principalId}'`);
      const inspector = await command(world.player.credential, "ReadHoldings");
      expect([inspector.status, found(inspector.text)]).toEqual([403, []]);
      const read = await command(world.owner.credential, "ReadHoldings");
      expect(read.status).toBe(200);
      const { value } = decodeCanonicalNode(JSON.parse(read.text)) as any;
      const whose = (holding: string) =>
        value.holdings
          .find((deck: { holding: string }) => deck.holding === holding)
          .hands.map((hand: { personaId: string; pieces: Piece[] }) => [
            hand.personaId,
            hand.pieces.map(({ id }) => id),
          ]);
      expect(whose("role")).toEqual([[ada.personaId, [wolf.id]], [bo.personaId, [seer.id]]]); // biome-ignore format: a row
      expect(whose("hand")).toHaveLength(3);
      expect(
        await sql(`SELECT string_agg(principal_id || payload::text, ',') FROM clockgrove.events
          WHERE event_type='HoldingsRead'`),
      ).toBe(`${world.owner.principalId}{}`);
      // The same bytes again are read afresh: a card passed since is in its new hand.
      const [given] = (await holding(bo)).pieces.filter(({ id }) => !id.startsWith("secret-"));
      const gift = { kind: "pass", pieceId: given!.id, personId: cal.personaId };
      expect(await act(bo, gift)).toMatchObject(done);
      const again = () => command(world.owner.credential, "ReadHoldings", read.commandId);
      // Each reading is on record by itself, with the revision it read, which the answer gives.
      const readings = [decodeCanonicalNode(JSON.parse(read.text)) as any];
      const calHolds = async () => {
        const { status, text } = await again();
        expect(status).toBe(200);
        const answer = decodeCanonicalNode(JSON.parse(text)) as any;
        const { value } = answer;
        expect(answer.commandId).toBe(read.commandId);
        expect(value.revision).toBe(
          await sql(`SELECT result->'value'->>'revision' FROM clockgrove.command_receipts
            WHERE command_id='${answer.events[0].eventId.replace(/:event:0$/u, "")}'`),
        );
        expect(BigInt(value.revision)).toBeGreaterThan(BigInt(readings[0].value.revision));
        readings.push(answer);
        const { hands } = value.holdings.find((deck: any) => deck.holding === "hand");
        return hands
          .find((hand: any) => hand.personaId === cal.personaId)
          .pieces.map(({ id }: Piece) => id);
      };
      expect(await calHolds()).toContain(given!.id);
      // Whoever has lost the grant, the ceiling or the ownership since is refused, and told no more
      // than one who never read.
      const member = `principal_id='${world.owner.principalId}'`;
      await sql(`CREATE TABLE public.kept_member AS
        SELECT * FROM clockgrove.world_memberships WHERE ${member}`);
      const lost = [
        "grants=array_remove(grants,'runtime:world-inspect')",
        `privacy_ceiling='{"version":1,"allowedCategories":["public_scene"]}'`,
        "roles=array_replace(roles,'owner','member')",
      ];
      // The earlier answer is not even looked up for them: here it is one that cannot be read.
      const receipt = `UPDATE clockgrove.command_receipts AS receipt SET result=`;
      const unguarded = "SET session_replication_role=replica;";
      await sql(`CREATE TABLE public.kept_receipt AS SELECT command_id, result
        FROM clockgrove.command_receipts WHERE command_id='${read.commandId}';
        ${unguarded} ${receipt}'0' WHERE command_id='${read.commandId}'`);
      for (const loss of lost) {
        await sql(`UPDATE clockgrove.world_memberships SET ${loss} WHERE ${member}`);
        const [repeated, fresh] = [
          await again(),
          await command(world.owner.credential, "ReadHoldings"),
        ];
        expect([loss, repeated.status, found(repeated.text)]).toEqual([loss, 403, []]);
        expect(repeated.text).toBe(fresh.text);
        await sql(`UPDATE clockgrove.world_memberships AS member
          SET grants=kept.grants, privacy_ceiling=kept.privacy_ceiling, roles=kept.roles
          FROM public.kept_member AS kept
          WHERE (member.tenant_id,member.world_id,member.timeline_id,member.space_id,member.principal_id)
            =(kept.tenant_id,kept.world_id,kept.timeline_id,kept.space_id,kept.principal_id)`);
      }
      await sql(`${unguarded} ${receipt}kept.result FROM public.kept_receipt AS kept
        WHERE receipt.command_id=kept.command_id`);
      expect(await calHolds()).toContain(given!.id);
      expect(
        await sql(`SELECT string_agg(event_id || ' ' || principal_id, ',' ORDER BY partition_sequence)
          FROM clockgrove.events WHERE event_type='HoldingsRead'`),
      ).toBe(
        readings.map(({ events }) => `${events[0].eventId} ${world.owner.principalId}`).join(","),
      );
      expect(new Set(readings.map(({ events }) => events[0].eventId)).size).toBe(3);
      // An inspector is shown that it was read, never what it said.
      const chain = await post(
        "/v1/runtime/causal-chain",
        { schemaVersion: 1, ...scope, commandId: read.commandId },
        world.owner.credential,
      );
      const inspected = await chain.text();
      expect([chain.status, inspected.includes("HoldingsRead"), found(inspected)]).toEqual([
        200,
        true,
        [],
      ]);
      const journal = async (body: object) =>
        (await (
          await post(
            "/v1/runtime/journal",
            { schemaVersion: 1, ...scope, ...body },
            world.owner.credential,
          )
        ).json()) as Record<string, unknown>;
      const { journalHead } = await journal({});
      const replayed = await journal({ replayTo: journalHead });
      expect(replayed.replay).toMatchObject({ status: "replayed", matchesLive: true });
      expect(found(replayed)).toEqual([]);

      // Nor is it anywhere in the database, graph and memories included, beyond the private events and
      // the state itself.
      const tables = JSON.parse(
        await sql(`SELECT json_agg(DISTINCT format('%I.%I', table_schema, table_name))
          FROM information_schema.tables
          WHERE table_schema LIKE 'clockgrove%' AND table_type='BASE TABLE'`),
      ) as string[];
      const known: Record<string, string> = {
        "clockgrove.journal_events": "event_type<>'visitor.holding'",
      };
      const holds = await sql(
        tables
          .map(
            (table) => `SELECT '${table}' AS held FROM ${table} AS t
              WHERE to_jsonb(t)::text ~ 'PLANTED-HOLDING|"planted"|SECRET-ROLE|secret-'
                AND ${known[table] ?? "true"} GROUP BY 1`,
          )
          .join(" UNION ALL "),
      );
      // A fork keeps the state before each change, which no role but its own functions can read.
      expect(holds.split("\n").sort()).toEqual([
        "clockgrove.fork_row_changes",
        "clockgrove.partition_states",
      ]);
    });
  });
});
