// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: A visitor's look answered from the place its owner keeps is the look of the whole partition read from PostgreSQL, in the dark and the light, after every kind of visitor act and for each visitor and a watcher, who sees who is there, what they hold and the light they made, and reads no partition row, with one physical load across the first look, act and look; it shows the committed receipt of a queued act, waits for the write of the acts it shows and of no later one, never shows one whose write failed, reads typed surroundings from saved rows while a step waits for its act, and reads the place whole once when another writer moved it
import { KeptState, LivePartition } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { type PostgreSqlClient, PostgreSqlPlaceJournal } from "@clockgrove/persistence";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { KeptLooks } from "../src/kept-looks.js";
import { measuredOwner, placeLoaded } from "../src/play-metrics.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

type Visitors = Awaited<ReturnType<typeof visitorFixture>>;

it("looks at the place its owner keeps, reading no partition row", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const world = await visitorFixture(fixture, "dark-carrying");
    const { sql, submit, target, route, identity, authorization } = world;
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','alice'),('${target.tenantId}','watcher');
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'watcher','watcher-member','watcher-persona','{world-guest,world-watcher}','{runtime:world-observe}',privacy_ceiling,now()
        FROM clockgrove.world_memberships WHERE principal_id='reader';
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now()
        FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    const alice: Visitors["identity"] = {
      principalId: decodeOpaqueId("alice", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
    };
    const watcher: Visitors["identity"] = {
      principalId: decodeOpaqueId("watcher", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("watcher-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("watcher-persona", "WorldPersonaId"),
    };
    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    const contextOf = (visitor: Visitors["identity"]) =>
      constructTrustedExecutionContext({
        version: 1,
        ...scope,
        ...visitor,
        ...testPlayerCaller,
        roles: visitor === watcher ? ["world-guest", "world-watcher"] : ["member"],
        grants: [
          ...(visitor === watcher ? [] : ["runtime:world-command"]),
          "runtime:world-observe",
        ],
        privacyCeiling: authorization.privacyCeiling,
        correlationId: "look",
        requestId: "look",
        codeVersion: "test",
        protocolVersion: 1,
      });
    await withClient(fixture.environment, async (raw: PostgreSqlClient) => {
      let whole = 0;
      const sent: string[] = [];
      const client: PostgreSqlClient = {
        query: (text, values) => {
          sent.push(text);
          if (text.includes("read_partition_rows")) whole += 1;
          return raw.query(text, values);
        },
      };
      let hold: Promise<void> | undefined;
      let actLoads = 0;
      const journal = new PostgreSqlPlaceJournal(
        (work) =>
          withClient(fixture.environment, (connection: PostgreSqlClient) =>
            work({
              query: (text, values) => {
                if (text.includes("read_partition_rows")) actLoads++;
                return connection.query(text, values);
              },
            }),
          ),
        {
          looked: () => kept.lookedPlace,
          ownerGeneration: 0n,
          testHooks: { beforeWrite: async () => hold },
        },
      );
      let acts: PostgreSqlPlaceJournal | undefined = journal;
      const kept = new KeptLooks(() => acts);
      const owner = new PostgreSqlCommandOwner(client);
      const reference = new PostgreSqlCommandOwner(raw);
      const act = (
        key: string,
        input?: string | object,
        type?: string,
        visitor = identity,
        through = journal.forAct({}),
      ) => submit(key, input, null, visitor, type, undefined, through);
      const revision = async () =>
        BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
      const carry = async (key: string, action: object, visitor = identity) =>
        submit(key, action, await revision(), visitor, undefined, undefined, journal);
      /** Each visitor's look from the kept place, as the look of the whole partition. */
      const looks = async () => {
        const seen = [];
        for (const visitor of [identity, alice]) {
          const context = contextOf(visitor);
          const before = whole;
          const look = await owner.look(scope, context, kept);
          expect(whole - before).toBe(0);
          expect(look).toEqual(await reference.look(scope, context));
          seen.push(look);
        }
        return seen;
      };

      /** A watcher's look from the kept place, as the look of the whole partition. */
      const watched = async () => {
        const before = whole;
        const look = await owner.look(scope, contextOf(watcher), kept);
        expect(whole).toBe(before);
        expect(look).toEqual(await reference.look(scope, contextOf(watcher)));
        return look;
      };

      // The first look reads the place whole, and keeps it even though nobody has joined.
      const measured = () =>
        measuredOwner(true, () => owner.look(scope, contextOf(identity), kept));
      expect((await measured()).playMetrics?.placeInMemory).toBe(false);
      expect(whole).toBe(1);
      // No joined body yet, so the place snapshot is the entire read.
      expect(sent.splice(0)).toEqual([expect.stringContaining("read_partition_rows")]);
      await looks();
      expect(sent.splice(0)).toEqual([
        expect.stringContaining("visitor_authorized"),
        expect.stringContaining("visitor_authorized"),
      ]);
      await act("join");
      expect((await measured()).playMetrics).toMatchObject({
        placeInMemory: true,
        packInMemory: true,
      });
      expect(whole + actLoads).toBe(1);
      // A typed act can inspect surroundings without consulting memory before its delivered look.
      const turn = await measuredOwner(true, async () => {
        await owner.look(scope, contextOf(identity));
        return owner.look(scope, contextOf(identity), kept);
      });
      expect.soft(turn.playMetrics?.placeInMemory).toBe(true);
      expect(turn.playMetrics?.placeReads).toEqual([
        { name: "look", loaded: true },
        { name: "look", loaded: false },
      ]);
      await act("alice-join", undefined, undefined, alice);
      const sense = (kind: string, objectId?: string) => ({
        action: { kind, ...(objectId && { target: objectId }) },
      });
      const [dark] = await looks();
      expect(dark).toMatchObject({ name: "Darkness", entities: [] });
      sent.length = 0;
      expect(await owner.look(scope, contextOf(identity), kept)).toEqual(dark);
      expect(sent).toEqual([expect.stringContaining("look_hearing")]);
      expect(await watched()).toMatchObject({ name: "Darkness", entities: [] });
      // Start both journal calls together, regardless of when their fixture connections open.
      journal.forget();
      const ready = Promise.withResolvers<void>();
      let entered = 0;
      const shared = await Promise.all(
        [identity, alice].map((visitor) => {
          const through = journal.forAct({ onLoad: placeLoaded });
          return measuredOwner(true, () =>
            act(`shared-${visitor.principalId}`, sense("listen"), "visitor.sense", visitor, {
              ...through,
              executeWorldCommand: async (...args) => {
                if (++entered === 2) ready.resolve();
                await ready.promise;
                return through.executeWorldCommand(...args);
              },
            }),
          );
        }),
      );
      expect(actLoads).toBe(1);
      expect(shared.map((result) => result.playMetrics?.placeLoaded)).toEqual([true, true]);
      await act("hear", sense("listen"), "visitor.sense");
      await act("alice-hears", sense("listen"), "visitor.sense", alice);
      await looks();
      await act("light", sense("light", "beacon.hammer"), "visitor.sense");
      const [lit] = await looks();
      sent.length = 0;
      expect(await owner.look(scope, contextOf(identity), kept)).toEqual(lit);
      expect(sent).toEqual([expect.stringContaining("look_hearing")]);
      expect(lit).not.toMatchObject({ name: "Darkness" });
      expect(lit).toHaveProperty("soundChanges.length", 1);
      const axe = "visitor-object-9";
      const both = [{ id: identity.personaId }, { id: alice.personaId }];
      const seen = await watched();
      expect(seen).toMatchObject({ name: (lit as { name: string }).name, watching: true });
      expect(seen).toMatchObject({ people: both.reverse() });
      await carry("take", { kind: "pickup", objectId: axe });
      expect((await looks())[0]).toMatchObject({ inventory: [axe] });
      const offered = await carry("give", {
        kind: "give",
        objectId: axe,
        recipient: { kind: "persona", personaId: alice.personaId },
      });
      await carry(
        "accept",
        { kind: "accept-gift", giftId: (offered.value as { giftId?: string }).giftId },
        alice,
      );
      expect((await looks())[1]).toMatchObject({ inventory: [expect.any(String)] });
      // Both pickups must reach the journal to race for the same revision.
      expect(
        (
          await act(
            "alice-allows",
            { action: { kind: "own-allow", objectId: axe, to: identity.personaId } },
            "visitor.commons",
            alice,
          )
        ).outcome,
      ).toBe("committed");
      await act("north", "north");
      expect((await looks())[0]).toMatchObject({ spaceId: "beacon.gallery" });

      // Every look so far read the partition's things through the place, never put together whole.
      const glanced = vi.spyOn(LivePartition.prototype, "glance");
      await looks();
      const live = glanced.mock.contexts[0] as LivePartition;
      const { materialized } = live.steps()!;
      await owner.look(scope, contextOf(identity), kept);
      expect(live.steps()!.materialized).toBe(materialized);
      glanced.mockRestore();

      // An act in memory whose write is held is shown only once it is committed.
      await sql(`INSERT INTO clockgrove.waiting_acts
        (tenant_id, world_id, timeline_id, space_id, command_id, principal_id, persona_id, act, takes, request_hash, request)
        VALUES ('${tenantId}', '${worldId}', '${timelineId}', '${scope.spaceId}', 'snuff',
          'alice', 'alice-persona', 'extinguish', 0, repeat('0',64), '{}')`);
      const gate = Promise.withResolvers<void>();
      hold = gate.promise;
      const stepped = Promise.withResolvers<void>();
      const snuffing = act(
        "snuff",
        sense("extinguish", "beacon.hammer"),
        "visitor.sense",
        alice,
        journal.forAct({ stepped: () => stepped.resolve() }),
      );
      await stepped.promise;
      sent.length = 0;
      const committing = vi.spyOn(kept, "committed");
      let answered = false;
      const waiting = owner
        .look(scope, contextOf(alice), kept, true, owner.lookCheckpoint(scope, contextOf(alice)))
        .finally(() => {
          answered = true;
        });
      await vi.waitFor(() => expect(committing).toHaveBeenCalledOnce());
      committing.mockRestore();
      expect(answered).toBe(false);
      hold = undefined;
      gate.resolve();
      expect((await snuffing).outcome).toBe("committed");
      expect(await waiting).toMatchObject({
        name: "Darkness",
        acts: [{ commandId: "snuff", status: "committed", value: { lightChanged: true } }],
      });
      expect(sent.filter((query) => query.includes("waiting_acts"))).toHaveLength(2);
      await sql("DELETE FROM clockgrove.waiting_acts WHERE command_id='snuff'");

      // Later acts written on the same connection do not keep a look waiting for them.
      const [first, second] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      const committed = vi.spyOn(kept, "committed");
      const walking = async (key: string, exit: string) => {
        const inMemory = Promise.withResolvers<void>();
        const through = journal.forAct({ stepped: () => inMemory.resolve() });
        const answer = act(key, exit, undefined, identity, through);
        await inMemory.promise;
        return { answer };
      };
      hold = first.promise;
      const earlier = await walking("back-south", "south");
      const between = owner.look(scope, contextOf(alice), kept);
      await vi.waitFor(() => expect(committed).toHaveBeenCalledTimes(1));
      const later = await walking("north-again", "north");
      hold = second.promise;
      first.resolve();
      expect(await between).toMatchObject({ name: "Darkness" });
      hold = undefined;
      second.resolve();
      await Promise.all([earlier.answer, later.answer]);

      // A step held for the act that follows it is waited for too, and the place is not read whole.
      const group = { speculative: false };
      const heldStep = Promise.withResolvers<void>();
      const holding = act(
        "held-light",
        sense("light", "beacon.hammer"),
        "visitor.sense",
        alice,
        journal.forAct({ group, followed: true, stepped: () => heldStep.resolve() }),
      );
      await heldStep.promise;
      const beforeMenu = whole;
      // The typed act needs its menu before it can follow the held step. Only the
      // ordinary look waits for the light. The menu still sees the saved dark room.
      const saved = await reference.surroundings(scope, contextOf(alice));
      expect(await owner.surroundings(scope, contextOf(alice), kept)).toEqual(saved);
      expect(whole - beforeMenu).toBe(1);
      const wholeBefore = whole;
      const held = owner.look(scope, contextOf(alice), kept);
      await vi.waitFor(() => expect(committed).toHaveBeenCalledTimes(2));
      journal.release(group);
      expect(await held).not.toMatchObject({ name: "Darkness" });
      expect(whole).toBe(wholeBefore);
      expect((await holding).outcome).toBe("committed");
      committed.mockRestore();
      await act("snuff-again", sense("extinguish", "beacon.hammer"), "visitor.sense", alice);

      // An act whose write fails never happened, and the look that waited for it does not show it.
      const failing = Promise.withResolvers<void>();
      hold = failing.promise;
      const lighting = Promise.withResolvers<void>();
      const lost = act(
        "light-lost",
        sense("light", "beacon.hammer"),
        "visitor.sense",
        alice,
        journal.forAct({ stepped: () => lighting.resolve() }),
      ).catch((error: unknown) => error);
      await lighting.promise;
      const unshown = owner.look(scope, contextOf(alice), kept);
      hold = undefined;
      failing.reject(new Error("the write is lost"));
      expect(await lost).toMatchObject({ message: "the write is lost" });
      expect(await unshown).toMatchObject({ name: "Darkness" });

      // Another writer commits first, taking the sequence and revision a held act expects: the look
      // of who lost the axe waits for that act's write, which fails, and shows what was committed.
      const pickUp = { kind: "pickup", objectId: axe };
      await carry("alice-drops", { ...pickUp, kind: "drop" }, alice);
      await act("south-for-axe", "south");
      await act("hear-axe", sense("listen"), "visitor.sense");
      const racing = Promise.withResolvers<void>();
      hold = racing.promise;
      const expected = await revision();
      const reached = Promise.withResolvers<void>();
      const losing = submit(
        "lost-take",
        pickUp,
        expected,
        identity,
        undefined,
        undefined,
        journal.forAct({ stepped: () => reached.resolve() }),
      ).catch((error: unknown) => error);
      await reached.promise;
      expect((await submit("won-take", pickUp, expected, alice)).outcome).toBe("committed");
      let shown = false;
      const loser = owner.look(scope, contextOf(identity), kept).finally(() => {
        shown = true;
      });
      await sql("SELECT pg_sleep(0.3)");
      expect(shown).toBe(false);
      hold = undefined;
      racing.resolve();
      expect(await loser).toMatchObject({ inventory: [] });
      await losing;
      await looks();

      // Another writer moved the place on: the acts' memory is behind, and one look reads the place
      // whole. The looks after it read what that look kept.
      await submit("elsewhere", sense("light", "beacon.hammer"), null, alice, "visitor.sense");
      const before = whole;
      const context = contextOf(alice);
      sent.length = 0;
      const again = await owner.look(scope, context, kept);
      expect(
        sent
          .slice(0, 2)
          .map((query) => [
            query.includes("read_partition_rows"),
            query.includes("asked_undo"),
            query.includes("waiting_acts"),
          ]),
      ).toEqual([
        [false, true, true],
        [true, true, true],
      ]);
      expect(whole - before).toBe(1);
      expect(again).not.toMatchObject({ name: "Darkness" });
      await looks();
      // The next act reloads the acts' memory, and looks come from it again.
      await act("snuff-last", sense("extinguish", "beacon.hammer"), "visitor.sense", alice);
      expect((await looks())[1]).toMatchObject({ name: "Darkness" });
      const lookedPlace = vi.spyOn(KeptState.prototype, "glance");
      await looks();
      expect(lookedPlace).not.toHaveBeenCalled();
      lookedPlace.mockRestore();
      // An owner transfer invalidates the old memory even without another event.
      const beforeTransfer = whole;
      await sql(
        "UPDATE clockgrove.partition_states SET clock_owner_generation=clock_owner_generation+1",
      );
      expect((await measured()).playMetrics?.placeInMemory).toBe(false);
      expect((await measured()).playMetrics?.placeInMemory).toBe(true);
      expect(whole - beforeTransfer).toBe(1);
      // An owner whose acts' memory is gone keeps what a look read whole.
      acts = undefined;
      await owner.look(scope, context, kept);
      await looks();
    });
  });
});
