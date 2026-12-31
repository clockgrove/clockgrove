// test-tier: 1
// test-seconds: 122
// test-claim: A player takes back their last act in a private Wickerfold: every store is as it was and as in a world that
//  never saw the act, play goes on alike, the record keeps what was taken back, and a friend who acted since must agree.
//  An offer, a standing act, a hidden piece, a closed subject, a pursuit, an account and a clash all go back.
//  An answer still coming to words taken back is never said, and leaves no memory.
//  A player who died comes back, with the offer, the lift, the standing act and the pursuit that ended with them.
//  Where time moves with play, a wait is taken back with the time it passed.
// test-reason: Undo spans the guest's tool, the place's owner, the journal and every store the database keeps of a world.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createPartitionSnapshot, SnapshotConflictError } from "@clockgrove/application";
import { decodeCanonicalNode, decodeOpaqueId } from "@clockgrove/contracts";
import { CONSOLIDATION_PAGE } from "@clockgrove/kernel";
import {
  PostgreSqlArtifactStore,
  PostgreSqlSnapshotStore,
  type R2BucketLike,
} from "@clockgrove/persistence";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { guestWorlds } from "./guest-shared-world.js";
import { type Mine, packWith, undoing } from "./private-world-undo-fixture.js";
import { growersModel, HOUR, STILE, serving, wickerfold } from "./wickerfold-world.js";
import { truthOf, withClient } from "./world-fixture.js";

/** Where the record stands, and what its readers and the place's owner keep for themselves: an undo moves these on. */
const MOVES_ON: Readonly<Record<string, string>> = {
  partition_states:
    "revision,covered_head_sequence,clock_policy,document_hash,state_hash,updated_at,clock_owner_generation,clock_owner_id,snapshot_attempted_at",
  rule_pass_cursors: "covered_sequence,updated_at",
  perception_cursors: "covered_sequence,updated_at",
};
const REVISION = /\["revision", \["bigint", "\d+"\]\]/gu;
/** Digests, minted IDs (with the line of work done again), the name a guest's ID gives them, the wall clock, and where in the record a thing stands. */
const MINTED =
  /membership-(?:guest-)?[0-9a-f]{16}|[a-z]+(?:id)?[_-][0-9a-f]{16,64}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{64}(?:\/line\/\d+)?|Guest [0-9a-f]{6}|\d{4}-\d\d-\d\dT[\d:.]+[+-]\d\d:\d\d|(?<=evision": )\d+|(?<=wick\.village:)\d+(?=:)/gu;

const LIE = "I came on it like that.";
const DONE = "We are done with that.";
const NO = "Bettany Crake will not do that when asked.";
/** Bettany lies about the bed, and is done with whoever tells her lie back to her. */
const STANCES = {
  schemaVersion: 1,
  subjects: [
    {
      id: "bed",
      about: ["wick.village"],
      asked: ["the bed"],
      facts: [
        {
          id: "bed",
          claims: [
            { id: "bed-dug", says: "She dug it.", heard: ["you dug it"], true: true },
            { id: "bed-found", says: "She found it so.", heard: ["you found it dug"] },
          ],
        },
      ],
    },
  ],
  characters: [
    {
      actorId: "wick.bettany",
      believes: ["bed-dug"],
      subjects: [
        {
          subject: "bed",
          stance: "lie",
          claim: "bed-found",
          line: { says: LIE, claims: ["bed-found"] },
          tell: { says: "I dug it, before light.", claims: ["bed-dug"] },
          closed: { says: DONE, claims: [] },
          ends: { heard: "any" },
        },
      ],
    },
  ],
};
const VISITS = {
  id: "visits",
  name: "Visits",
  about: "Tell what happened.",
  players: { min: 1, max: 1 },
  start: { on: "players" },
  question: [{ ask: "Who arrived first?", answer: "person", event: "joined" }],
  endings: [
    {
      id: "told",
      name: "Told",
      how: "Give the account.",
      says: "The account holds.",
      result: "win",
      when: { is: "account-held" },
    },
  ],
};
const PIECES = ["moth", "lamp", "tide", "gull"].map((id) => ({ id, name: `The ${id}` }));
const group = (objectId: string) => ({
  objectId,
  orders: [
    { id: "charge", force: 6, protection: 0, ground: 0, cover: 0, tiredness: 0, supplies: 0 },
  ],
});

/** Wickerfold with a subject Bettany lies about, hidden pieces, a question, a clash and a watchful Bettany. */
const everything = (
  directory: string,
  change: {
    behavior?: (policy: any) => void;
    visitors?: (policy: any) => void;
    clock?: (policy: any) => void;
    facts?: object[];
  } = {},
) =>
  packWith(
    wickerfold,
    directory,
    {
      behavior: ({ policy }) => {
        change.behavior?.(policy);
        policy.stances = STANCES;
        policy.amounts = {
          schemaVersion: 1,
          kinds: ["guard", "rider"].map((kind, n) => ({
            kind,
            one: kind,
            many: `${kind}s`,
            mass: 10,
            splits: true,
            archetypeId: `wick.${n ? "whistle" : "flask"}-kind@1`,
          })),
          clashes: [
            {
              id: "well",
              spaceId: "wick.village",
              left: group("wick.flask"),
              right: group("wick.whistle"),
              chance: "even",
            },
          ],
        };
      },
      ...(change.clock && { clock: change.clock }),
      visitors: (policy) => {
        policy.notebook = true;
        // Two private worlds are compared row by row, so they draw alike.
        policy.fixedPrivateSeed = true;
        policy.games = [VISITS];
        policy.holdings = [
          { id: "hand", stream: "weather", pieces: PIECES, deal: 2, outside: "count" },
        ];
        for (const entity of policy.entities) {
          if (entity.id === "wick.bettany") entity.pursuitMs = 3000;
          if (entity.id === "wick.satchel") entity.cover = "in";
          if (["wick.flask", "wick.whistle"].includes(entity.id))
            Object.assign(entity, { targetUses: ["strike"], visitorUses: ["strike"] });
        }
        change.visitors?.(policy);
      },
    },
    {
      archetypes: Object.fromEntries(
        [
          ["flask", "guard"],
          ["whistle", "rider"],
        ].map(([name, kind]) => [
          name,
          ({ components }: any) => {
            const type = "clockgrove.resource";
            components[type] = { type, version: 1, state: { kind, quantity: 14 } };
          },
        ]),
      ),
      randomStreams: ["clash"],
      ...(change.facts && { facts: change.facts }),
    },
  );

/** Reads every row of every store an undo restores, once the world has nothing left to do. */
async function restoredRows(sql: (query: string) => Promise<string>) {
  const stores = await sql("SELECT string_agg(store, ' ') FROM clockgrove.undo_stores()");
  return async ({ scope: { worldId, timelineId } }: Mine) => {
    const all = stores.split(" ").map((store) => {
      const of =
        store === "media_writings"
          ? `world_id = '${worldId}'`
          : store === "actor_process_segments"
            ? `process_id IN (SELECT process_id FROM clockgrove.actor_processes WHERE timeline_id = '${timelineId}')`
            : store === "field_guide_operations"
              ? `session_id IN (SELECT session_id FROM clockgrove.conversation_sessions WHERE timeline_id = '${timelineId}')`
              : `timeline_id = '${timelineId}'`;
      return `SELECT '${store} ' || (to_jsonb(x) - '{${MOVES_ON[store] ?? ""}}'::text[])::text FROM clockgrove.${store} x WHERE ${of}`;
    });
    // What passes and what is said is perceived after it is done; many other acts nobody perceives.
    const idle = `NOT EXISTS (SELECT FROM clockgrove.consolidation_jobs
      WHERE timeline_id = '${timelineId}' AND state IN ('requested', 'manifested', 'decided'))
      AND NOT EXISTS (SELECT FROM clockgrove.perception_cursors c JOIN clockgrove.events e
          USING (tenant_id, timeline_id, partition_id)
        WHERE c.timeline_id = '${timelineId}' AND e.partition_sequence > c.covered_sequence
          AND (e.event_type = 'VisitorSpeech' OR e.command_id LIKE '%trusted:advance:%'))`;
    // Asked with the rows, in one statement: work that ends between two would leave its rows half done.
    all.push(`SELECT 'idle ' || (${idle})`);
    for (let was = ""; ; ) {
      const now = await sql(all.join(" UNION ALL "));
      if (now === was && now.split("\n").includes("idle true"))
        return now.replace(REVISION, "").split("\n").sort();
      was = now;
      await new Promise((done) => setTimeout(done, 500));
    }
  };
}

it("goes back to just before the act", async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "undo-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    let bucket: R2BucketLike;
    const serve = serving(
      fixture,
      workerScript,
      await everything(directory),
      path.join(directory, "games"),
      undefined,
      {},
      {
        onArtifactBucket: (value) => {
          bucket = value;
        },
      },
    );
    await serve("provision", async (world, call) => {
      const sql = truthOf(fixture);
      const { act, command, owner, undo, say, look, start, hours } = undoing(world, call, sql);
      const held = await restoredRows(sql);
      // Positions are allocated across worlds. Compare the same order within each
      // copy, retaining exact positions above and below an undo in the same world.
      const unnamed = (rows: string[]) => {
        const history = rows
          .filter((row) => row.startsWith("player_history "))
          .map((row) => JSON.parse(row.slice("player_history ".length)))
          .sort((a, b) => a.position - b.position);
        return [
          ...rows.filter((row) => !row.startsWith("player_history ")),
          ...history.map(
            (entry, position) => "player_history " + JSON.stringify({ ...entry, position }),
          ),
        ]
          .map((row) => row.replace(MINTED, "#"))
          .sort();
      };
      // Four simultaneous arrivals can fill the local bridge with consolidation workflows.
      // Freeze the first page on arrival alone, before a greeting can enter its manifests.
      const arrived = async () => {
        const guest = await start();
        const page = `SELECT count(*) FROM clockgrove.consolidation_jobs
          WHERE timeline_id = '${guest.scope.timelineId}' AND slot = 0 AND state = 'committed'`;
        while (Number(await sql(page)) < CONSOLIDATION_PAGE)
          await new Promise((done) => setTimeout(done, 500));
        return guest;
      };
      const [mine, fresh] = await Promise.all([arrived(), arrived()]);
      const [ours, busy] = await Promise.all([arrived(), arrived()]);
      const water = (of: Mine) => act(of, "plot-water", { plotId: STILE, quantity: 1 });

      const claimAndWater = async (of: Mine) => {
        expect(await act(of, "plot-claim", { plotId: STILE })).toMatchObject({
          status: "committed",
        });
        expect(await water(of)).toMatchObject({ status: "committed" });
      };
      const lastAct = async () => {
        await Promise.all(
          [mine, fresh].map(async (of) => {
            expect(await say(of, "Morning, Bettany.")).toMatchObject({ status: "committed" });
            await claimAndWater(of);
          }),
        );
        const before = await held(mine);
        // Everyone hears it and remembers it, and an hour passes.
        await say(mine, "Bettany, your quickcress is the finest on the lane.");
        await hours(mine, 1);
        expect(await held(mine)).not.toEqual(before);
        const inPlay = `clockgrove.events WHERE timeline_id = '${mine.scope.timelineId}'`;
        const head = await sql(`SELECT max(partition_sequence) FROM ${inPlay}`);
        const record = () =>
          sql(`SELECT count(*) || md5(string_agg(to_jsonb(e)::text, '' ORDER BY journal_position)) FROM clockgrove.journal_events e
            WHERE timeline_id = '${mine.scope.timelineId}' AND partition_sequence <= ${head}`);
        const written = await record();

        // Pause a snapshot writer after it reads the completed hour.
        const scope = {
          tenantId: decodeOpaqueId(mine.scope.tenantId, "TenantId"),
          worldId: decodeOpaqueId(mine.scope.worldId, "WorldId"),
          timelineId: decodeOpaqueId(mine.scope.timelineId, "TimelineId"),
          partitionId: decodeOpaqueId(
            await sql(
              `SELECT partition_id FROM clockgrove.partition_states WHERE timeline_id = '${mine.scope.timelineId}'`,
            ),
            "PartitionId",
          ),
        };
        const system = {
          tenantId: scope.tenantId,
          principalId: decodeOpaqueId(`system:world:${scope.worldId}`, "PrincipalId"),
          privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
        };
        const old = await withClient(fixture.environment, async (client) =>
          new PostgreSqlSnapshotStore(client).readCommitted(system, scope),
        );
        expect(old?.coveredPartitionSequence).toBe(BigInt(head));
        if (!old) throw new Error("missing committed state");

        expect(await undo(mine)).toMatchObject({
          status: "committed",
          text: "Taken back.",
          undone: { acts: 1, players: [mine.personaId], kept: [] },
        });
        expect(await held(mine)).toEqual(before);
        expect(unnamed(before)).toEqual(unnamed(await held(fresh)));

        // The record is as it was, and its owner reads what was taken back, marked so. Newest first:
        expect(await record()).toBe(written);
        const { events } = await owner("journal", { schemaVersion: 1, ...mine.scope });
        const { takenBack, commandId } = events.find(({ type }: any) => type === "VisitorSpeech");
        expect(takenBack).toBe(true);
        const kept = events.filter((event: any) => !event.takenBack);
        expect(kept.slice(0, 2).map(({ type }: any) => type)).toEqual([
          "ClockPolicyChanged",
          "visitor.commons",
        ]);
        expect(await owner("why", { version: 1, ...mine.scope, commandId })).toMatchObject({
          receiptStatus: "committed",
          takenBack: true,
        });

        // Its artifact and index write arrive after undo has deleted discarded snapshots.
        const published = await withClient(fixture.environment, async (client) => {
          try {
            return await createPartitionSnapshot(
              system,
              scope,
              {
                snapshots: new PostgreSqlSnapshotStore(client),
                artifacts: new PostgreSqlArtifactStore(client, { bucket }),
              },
              old,
            );
          } catch (error) {
            if (!(error instanceof SnapshotConflictError)) throw error;
            return undefined;
          }
        });

        // Play goes on as in the world that never saw it.
        await Promise.all(
          [mine, fresh].map(async (of) => {
            expect(await water(of)).toMatchObject({ status: "committed" });
            if (of === mine) {
              expect((await look(mine)).holding?.pieces).toHaveLength(2);
              expect(published).toBeUndefined();
            }
            await hours(of, 1);
          }),
        );
        expect(unnamed(await held(mine))).toEqual(unnamed(await held(fresh)));
        expect(
          await sql(`SELECT simulation_time || ' ' || (covered_sequence >= covered_head_sequence)
          FROM clockgrove.partition_states JOIN clockgrove.rule_pass_cursors USING (tenant_id, timeline_id, partition_id)
          WHERE timeline_id = '${scope.timelineId}'`),
        ).toBe(`${HOUR} true`);
      };

      const friends = async () => {
        const friend = (await call("play_join", { invitation: ours.invitation })).value;
        expect(await say(ours, "Shall we?")).toMatchObject({ status: "committed" });
        expect(await say(friend, "Let us.")).toMatchObject({ status: "committed" });
        const asked = await undo(ours);
        expect(asked).toMatchObject({
          status: "refused",
          code: "agreement-needed",
          waiting: [friend.personaId],
        });
        const { undoId } = asked;
        expect((await look(friend)).undo).toMatchObject({ undoId, needsYou: true });
        expect((await look(ours)).undo).toMatchObject({ undoId, needsYou: false });
        // Neither time, nor asking again, nor their next act is a yes.
        await hours(ours, 1);
        await say(friend, "The can is heavy today.");
        expect(await undo(ours)).toEqual(asked);
        expect(await act(friend, "undo-agree", { undoId: "another" })).toMatchObject({
          code: "no-such-undo",
        });
        expect(await act(friend, "undo-decline", { undoId })).toMatchObject({
          code: "undo-declined",
        });
        expect((await look(friend)).undo).toBeUndefined();
        const asks = await undo(ours);
        expect(asks).toMatchObject({ code: "agreement-needed" });
        const agreed = await act(friend, "undo-agree", { undoId: asks.undoId });
        expect(agreed).toMatchObject({ status: "committed", undone: { acts: 3 } });
        // Listed by private principal, which says nothing of the order of this world's public ids.
        expect(agreed.undone.players.sort()).toEqual([ours.personaId, friend.personaId].sort());
        expect((await look(ours)).undo).toBeUndefined();

        // One who came in after the act agrees to a world that has not seen them yet, and comes in again.
        await say(ours, "Who is there?");
        const late = (await call("play_join", { invitation: ours.invitation })).value;
        const { undoId: last, waiting } = await undo(ours);
        expect(waiting).toEqual([late.personaId]);
        expect(await act(late, "undo-agree", { undoId: last })).toMatchObject({
          status: "committed",
          undone: { acts: 1, players: [ours.personaId] },
        });
        expect(await say(late, "Still here?")).toMatchObject({ code: "not-joined" });
        const again = await call("play_join", {
          invitation: ours.invitation,
          token: late.token,
        });
        expect(again.value.personaId).toBe(late.personaId);
        expect(await say(again.value, "It is me again.")).toMatchObject({ status: "committed" });
      };
      /** Each kind of thing an act leaves in the world: all there, and then none of it. */
      const everyKind = async () => {
        const { scope, token } = busy;
        const talk = async (text: string) =>
          (await call("talk", { token, personId: "wick.bettany", text })).value.outcome.reply?.text;
        await claimAndWater(busy);
        expect(await act(busy, "game-start", { game: "visits" })).toMatchObject({
          status: "committed",
        });
        // A conversation an undo reaches into stays, closed, so what it holds is no measure here.
        const world = async () =>
          (await held(busy)).filter((row) => !row.startsWith("conversation_sessions "));
        const state = () =>
          sql(`SELECT document::text || clockgrove.read_partition_rows(tenant_id, timeline_id, partition_id)::text
            FROM clockgrove.partition_states WHERE timeline_id = '${scope.timelineId}'`);
        const notebook = async () => (await call("play_notebook", { token })).value.entries;
        const entries = await notebook();
        const { playing } = (await call("play_games", { token })).value;
        expect(playing).toHaveLength(1);
        const { id: gameId } = playing[0];
        const { pieces } = (await look(busy)).holding;
        const [before, was] = [await world(), await state()];

        const offer = { give: "water", giveQuantity: 1, want: "food", wantQuantity: 1 };
        expect(await act(busy, "trade-offer", { to: "wick.bettany", ...offer })).toMatchObject({
          status: "committed",
        });
        await call("stand", { token, instruction: { kind: "wait", perception: "arrival" } });
        await act(busy, "play", { pieceId: pieces[0].id });
        expect(await talk("What of the bed?")).toBe(LIE);
        expect(await talk("I say you found it dug.")).toBe(DONE);
        // She had them in sight, and looks for them now.
        await command(scope, busy, "visitor.sense", {
          action: { kind: "hide", target: "wick.satchel" },
        });
        const answers = [{ answer: "nobody", citation: entries[0].eventId }];
        await command(scope, busy, "visitor.commons", {
          action: { kind: "game-account", gameId, answers },
        });
        const clash = { action: { kind: "amount-clash", id: "well" } };
        const confirmCommandId = await command(
          scope,
          busy,
          "visitor.commons",
          clash,
          "confirmation-required",
        );
        await command(scope, busy, "visitor.commons", { ...clash, confirmCommandId });
        // Her no is an act that changed nothing: only its receipt has it, and the notebook reads it there.
        const no = (
          await call("ask", {
            token,
            characterId: "wick.bettany",
            act: "take",
            thingId: "wick.whistle",
          })
        ).value.outcome;
        expect(no).toMatchObject({ status: "refused", code: "declined", reason: NO });
        expect((await notebook()).at(-1)).toMatchObject({ kind: "told", said: NO });
        const now = await state();
        for (const left of ["visitor-offer-", "instruction", "bed-found", "searching"])
          expect([left, was.includes(left), now.includes(left)]).toEqual([left, false, true]);
        for (let acts = 8; acts; acts -= 1)
          expect(await undo(busy)).toMatchObject({ status: "committed", undone: { acts: 1 } });
        // Row by row: the whole of both is too much to print where they differ.
        const after = await world();
        expect(after.filter((row) => !before.includes(row))).toEqual([]);
        expect(before.filter((row) => !after.includes(row))).toEqual([]);
        expect((await look(busy)).holding.pieces).toEqual(pieces);
        expect(await notebook()).toEqual(entries);
        // She has not been told, and is not done with them: a closed conversation leaves its thread free.
        expect(await talk("What of the bed?")).toBe(LIE);
      };
      await Promise.all([lastAct(), friends(), everyKind()]);
    });
  });
}, 300_000);

it("brings back a player who died, and all that ended with them", async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "undo-death-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const fact = (name: string, value: unknown) => ({
    ...{ subject: "wick.whistle", fact: name, status: "confirmed", value },
  });
  const pack = await everything(directory, {
    // Hours without water, and nothing is left of anyone's health.
    behavior: (policy) => {
      policy.decisionIntervalMs = 600_000n;
      Object.assign(policy.wellbeing, {
        ...{ thirstPerInterval: 100, urgentThirst: 50, healthLossPerInterval: 10_000 },
      });
    },
    clock: (policy) => {
      policy.decisionIntervalMs = 600_000n;
    },
    visitors: (policy) => {
      delete policy.games;
      Object.assign(policy, {
        ...{ playerNeeds: {}, carrying: true },
        harm: true,
      });
    },
    facts: [fact("mass", 20_000), fact("people", 2), fact("size", "two-person")],
  });
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, workerScript, pack, path.join(directory, "games"));
    await serve("provision", async (world, call) => {
      const sql = truthOf(fixture);
      const { act, command, undo, say, look, start, hours } = undoing(world, call, sql);
      const held = await restoredRows(sql);
      const mine = await start();
      const friend = (await call("play_join", { invitation: mine.invitation })).value;
      const { scope, token } = mine;
      await act(mine, "plot-claim", { plotId: STILE });
      await hours(mine, 3);
      const offer = { give: "water", giveQuantity: 1, want: "food", wantQuantity: 1 };
      expect(await act(mine, "trade-offer", { to: "wick.bettany", ...offer })).toMatchObject({
        status: "committed",
      });
      await act(mine, "lift", { objectId: "wick.whistle", personId: friend.personaId });
      await call("stand", { token, instruction: { kind: "wait", perception: "arrival" } });
      await command(scope, mine, "visitor.sense", {
        action: { kind: "hide", target: "wick.satchel" },
      });
      const state = () =>
        sql(`SELECT document::text || clockgrove.read_partition_rows(tenant_id, timeline_id, partition_id)::text
          FROM clockgrove.partition_states WHERE timeline_id = '${scope.timelineId}'`);
      const ended = ["visitor-offer-", "bearers", "instruction", "searching"];
      const has = async () => {
        const now = await state();
        return [...ended, "diedBy"].map((one) => now.includes(one));
      };
      const die = async () => {
        const action = { kind: "fatal", agree: ["harm", "fatal"] };
        const care = [scope, mine, "visitor.care"] as const;
        const confirmCommandId = await command(...care, { action }, "confirmation-required");
        await command(...care, { action, confirmCommandId });
      };
      const alive = [...ended.map(() => true), false];
      const dead = alive.map((one) => !one);
      expect(await has()).toEqual(alive);
      const before = await held(mine);

      await die();
      expect(await has()).toEqual(dead);
      expect(await say(mine, "Hello?")).toMatchObject({ reason: "This body has died." });
      expect(await undo(mine)).toMatchObject({ status: "committed", undone: { acts: 1 } });
      const after = await held(mine);
      expect(after.filter((row) => !before.includes(row))).toEqual([]);
      expect(before.filter((row) => !after.includes(row))).toEqual([]);

      // Dead, they still ask a friend who has acted since, and come back at their yes.
      await die();
      await say(friend, "Oh no.");
      expect(await undo(mine)).toMatchObject({
        code: "agreement-needed",
        waiting: [friend.personaId],
      });
      const { undoId } = (await look(friend)).undo;
      expect(await act(friend, "undo-agree", { undoId })).toMatchObject({ undone: { acts: 2 } });
      expect(await has()).toEqual(alive);
      expect(await say(mine, "Hello!")).toMatchObject({ status: "committed" });
    });
  });
}, 300_000);

it("lets no answer still coming into the world gone back to", async ({ onTestFinished }) => {
  const directory = await mkdtemp(path.join(tmpdir(), "undo-late-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  let asked = () => {};
  let answering = Promise.resolve();
  const late = /the late one/u;
  const heard: string[] = [];
  const model = await growersModel(async (words, prompt) => {
    heard.push(prompt);
    if (late.test(words)) {
      asked();
      await answering;
    }
    return { reply: [{ text: "Good day to you." }], command: null };
  }, onTestFinished);
  const workerScript = bundleLocalWorker(directory);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const games = path.join(directory, "games");
    const serve = serving(fixture, workerScript, wickerfold, games, model.origin);
    await serve("provision", async (world, call) => {
      const sql = truthOf(fixture);
      const { say, undo, start } = undoing(world, call, sql);
      // Their first words to her, and words in a conversation that has begun.
      for (const begun of [false, true]) {
        const mine = await start();
        const talk = async (text: string, talkId = text.replace(/\W+/gu, "-")) =>
          (await call("talk", { token: mine.token, personId: "wick.bettany", text, talkId })).value
            .outcome;
        const inPlay = () =>
          sql(`SELECT string_agg(event_id || payload, ' ' ORDER BY partition_sequence)
            FROM clockgrove.events WHERE timeline_id = '${mine.scope.timelineId}'`);
        const { reply } = begun ? await talk("Morning, Bettany.") : { reply: undefined };
        expect(reply?.text).toBe(begun ? "Good day to you." : undefined);
        await say(mine, "Good morning, all.");
        const coming = new Promise<void>((done) => {
          asked = done;
        });
        const answer = Promise.withResolvers<void>();
        answering = answer.promise;
        const talking = talk("Now for the late one.");
        await coming;
        expect(await undo(mine)).toMatchObject({ status: "committed", undone: { acts: 1 } });
        const before = await inPlay();
        expect(before).not.toMatch(late);
        answer.resolve();
        // Nor do they come back when the same words are sent again.
        const unanswered = { reply: null, reason: "They did not answer." };
        expect(await talking).toMatchObject(unanswered);
        expect(await talk("Now for the late one.")).toMatchObject(unanswered);
        expect(await inPlay()).toBe(before);

        // She talks as ever, and knows nothing of it.
        heard.length = 0;
        expect(await talk("How are the plots?")).toMatchObject({
          reply: { text: "Good day to you." },
        });
        expect(heard).toHaveLength(1);
        expect(heard[0]).not.toMatch(late);
        const known = `SELECT count(*) FROM (SELECT payload::text AS held FROM clockgrove.cognitive_events
          WHERE timeline_id = '${mine.scope.timelineId}') AS all_of_it WHERE held ~ 'the late one'`;
        expect(await sql(known)).toBe("0");
        // The late answer was no act: the next undo takes back this last Talk.
        // What her answer cost stays spent, is recorded, and is told.
        const back = await undo(mine);
        expect(back).toMatchObject({ status: "committed", undone: { acts: 1 } });
        const [cost, ...more] = back.undone.kept;
        expect(more).toEqual([]);
        const calls = Number(/^what (\d+) model calls? cost$/u.exec(cost)?.[1]);
        expect(calls).toBeGreaterThan(0);
        expect(back.text).toBe(`Taken back. Kept all the same: ${cost}.`);
        expect(
          await sql(`SELECT payload #> '{fact,engine}' FROM clockgrove.events
            WHERE timeline_id = '${mine.scope.timelineId}' AND payload #>> '{fact,action}' = 'undone'
            ORDER BY partition_sequence DESC LIMIT 1`),
        ).toBe(`{"sent": 0, "modelCalls": ${calls}}`);
        expect(await inPlay()).not.toContain("How are the plots?");
        expect(await inPlay()).toContain("Good morning, all.");
      }
    });
  });
}, 300_000);

it("gives back the time a wait passed, where time moves with play", async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { call, fixture } = await start("undo", true, undefined, { time: "play" });
  // Anyone may come in, but time does not go on by itself here.
  const { token, world } = (await call("play_start", { entry: "anyone" })).value;
  /** What came of an act, asked again while the world still lives through its time. */
  const outcome = async (tool: string, args: object) => {
    let { outcome } = (await call(tool, { token, ...args })).value;
    while (outcome.status === "pending")
      ({ outcome } = (await call("play_act", { token, retry: outcome.retry })).value);
    return outcome;
  };
  const clock = async () =>
    JSON.parse(
      await truthOf(fixture as never)(`SELECT json_build_array(simulation_time::text, clock_policy)
        FROM clockgrove.partition_states WHERE world_id = '${world.worldId}'`),
    ) as [string, unknown];
  /** The clock without its version, which only grows, and when it was written. */
  const stands = ([time, policy]: [string, unknown]) => {
    const {
      version: _,
      wallAnchor: __,
      ...rest
    } = decodeCanonicalNode(policy) as object as {
      readonly version: bigint;
      readonly wallAnchor: bigint;
    };
    return { time, ...rest };
  };
  const gone = await outcome("go", { exit: "north" });
  expect(gone).toMatchObject({ status: "committed" });
  const before = await clock();
  const nap = { minutes: 5, key: "nap" };
  const waited = await outcome("sleep", nap);
  expect(Number((await clock())[0]) - Number(before[0])).toBe(5 * 60_000);

  expect(await outcome("action", { kind: "undo" })).toMatchObject({
    status: "committed",
    undone: { acts: 1 },
  });
  expect(stands(await clock())).toEqual(stands(before));
  // The same wait sent again is answered from the record, and passes no time.
  expect((await outcome("sleep", nap)).simulationTime).toBe(waited.simulationTime);
  expect(stands(await clock())).toEqual(stands(before));
  // The next act goes on from there.
  await outcome("go", { exit: "south" });
  expect(Number((await clock())[0]) - Number(before[0])).toBe(60_000);
}, 120_000);
