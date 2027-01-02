// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 7
// test-claim: Taking a deleted photo or recording out of the world replays: from birth and from a
//  snapshot, to a state without the thing wherever it lay (in a hand, a chest or on the floor),
//  equal to what the commands left, a writing, an answer and a tear included, in the scene feed and the rule pass too. What a turn stores
//  after the deletion is swept, out of the bucket too, with nobody coming back. A world with nothing
//  deleted replays to exactly the bytes it had, and a deletion changes no byte of the record before it.

import { createHash, randomUUID } from "node:crypto";
import {
  broughtObjectId,
  createPartitionSnapshot,
  decodePartitionState,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  replayToSequence,
  VISITOR_WITHDRAWN,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { canonicalBytes } from "@clockgrove/kernel";
import {
  beginMediaDeletion,
  forgetBroughtMedia,
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
  thingLeavings,
  withClientTransaction,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { sweepDeletedMedia } from "../src/cloudflare-entry.js";
import { type RulePassState, recordCommittedRuleFirings } from "../src/rule-firings.js";
import { sceneHistory } from "../src/scene-perception-history.js";
import { story } from "../src/turn-art.js";
import { worldTurn } from "../src/world-media.js";
import { worldMediaStore } from "../src/world-media-store.js";
import { holdMediaTime } from "./media-time.js";
import { trustedTestContext } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { connectionString, type DatabaseFixture, withClient } from "./world-fixture.js";

it("replays a deletion to a world without the thing, and an undeleted world byte for byte", async () => {
  holdMediaTime();
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, sql, identity, target, route, authorization } = await visitorFixture(
      fixture,
      "bringing",
    );
    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, partitionId: route.partitionId };
    const system = {
      tenantId,
      principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
      privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
    };
    // The canonical bytes a state is hashed and stored by, as text.
    const text = (state: Parameters<typeof canonicalBytes>[0]) =>
      new TextDecoder().decode(canonicalBytes(state));
    const replayed = (through?: bigint) =>
      withClient(fixture.environment, async (client) => {
        const snapshots = new PostgreSqlSnapshotStore(client);
        const committed = await snapshots.readCommitted(system, scope);
        const { state } = await replayToSequence(
          system,
          scope,
          through ?? committed!.coveredPartitionSequence,
          committed!.packContentHash,
          {
            events: new JournalRangeReader(
              new PostgreSqlJournalRangeSource(client, system),
              JOURNAL_EVENT_REGISTRY,
            ),
            snapshots,
            artifacts: new PostgreSqlArtifactStore(client),
            birth: new PostgreSqlWorldProvisioningStore(client),
            decodeResource,
          },
        );
        // The pack's scripted memories are the birth's, read from it, not part of a committed state.
        const { scriptedCognition: _, ...physical } = state;
        return {
          state: physical,
          head: committed!.coveredPartitionSequence,
          committed: decodePartitionState(committed!.stored).state,
        };
      });
    const journal = async (through: bigint) =>
      createHash("sha256")
        .update(
          await sql(
            `SELECT string_agg(events::text, E'\n' ORDER BY partition_sequence) FROM clockgrove.events WHERE partition_id='${route.partitionId}' AND partition_sequence<=${through}`,
          ),
        )
        .digest("hex");

    let revision = 0n;
    const act = async (key: string, fields: object, type?: string) => {
      const mobility = type === undefined;
      const result = await submit(key, fields, mobility ? revision : null, identity, type);
      expect(result.value, key).toMatchObject({ status: "committed" });
      revision = BigInt((result.value as { revision: string }).revision);
      return result;
    };
    await submit("join");
    const bring = async (key: string, kind: "photo" | "sound") => {
      const item = randomUUID();
      await sql(`INSERT INTO clockgrove.media_items (tenant_id,world_id,item_id,principal_id,kind,state,words)
        VALUES ('${tenantId}','${worldId}','${item}','${identity.principalId}','${kind}','words','Words of ${key}')`);
      await act(`bring-${key}`, { item }, "visitor.bring");
      return { item, thing: broughtObjectId(item) };
    };
    const floor = await bring("floor", "photo");
    await act("drop", { kind: "drop", objectId: floor.thing });
    const chest = await bring("chest", "photo");
    await act("hide", {
      kind: "placeInContainer",
      objectId: chest.thing,
      containerId: "beacon.chest",
    });
    const hand = await bring("hand", "sound");
    const heard = await act("listen", { target: hand.thing }, "visitor.play");
    const kept = await bring("kept", "sound");
    const brought = [floor, chest, hand];
    // Written on, answered with another and torn up: the replays below hold what each left.
    const torn = await bring("torn", "photo");
    const writing = "a".repeat(64);
    await sql(`INSERT INTO clockgrove.media_writings (tenant_id,world_id,writing_id,principal_id,words)
      VALUES ('${tenantId}','${worldId}','${writing}','${identity.principalId}','Noted')`);
    const since = "b".repeat(64);
    await sql(`INSERT INTO clockgrove.media_writings (tenant_id,world_id,writing_id,principal_id,words)
      VALUES ('${tenantId}','${worldId}','${since}','${identity.principalId}','Noted since')`);
    await act("write", { target: kept.thing, writing }, "visitor.write");
    await act("answer", { target: floor.thing, with: kept.thing }, "visitor.reply");
    const tear = { target: torn.thing };
    expect((await submit("warned", tear, null, identity, "visitor.tear")).value).toMatchObject({
      refusal: { code: "confirmation-required" },
    });
    const { commandId: confirmCommandId } = await submit(
      "warned",
      tear,
      null,
      identity,
      "visitor.tear",
    );
    // The warning holds though the world has moved on since.
    await act("write-since", { target: torn.thing, writing: since }, "visitor.write");
    await act("tear", { ...tear, confirmCommandId }, "visitor.tear");
    await act("drop-torn", { kind: "drop", objectId: torn.thing });

    // Nothing deleted yet: the replay is the committed state, byte for byte.
    const whole = await replayed();
    const undeleted = text(whole.state);
    expect(undeleted).toBe(text(whole.committed));
    for (const { thing } of [...brought, kept]) expect(undeleted).toContain(thing);
    const record = await journal(whole.head);

    const make = worldMediaStore((run) => withClient(fixture.environment, run), scope, 100);
    const radio = {
      holder: "listener",
      medium: "sound",
      moment: "broadcast",
      limitMicrousd: 10,
      automatic: true,
      sourceEvents: [heard.events[0]!.eventId],
      allowed: async () => true,
    } as const;
    const play = async () => ({ frame: Buffer.from("Words of hand"), spentMicrousd: 1 });
    expect((await make(radio, play)).status).toBe("made");
    const collect = () => make({ ...radio, collect: true }, play);
    expect(await collect()).toEqual({ status: "kept", frame: Buffer.from("Words of hand") });
    // The new view has no brought thing. Only the page can tie these words to the play.
    const view = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    const eventId = heard.events[0]!.eventId;
    const captions = ["At the door.", "A visitor plays a recording: “Words of hand”", "Away."];
    for (const holder of ["guest", "member"]) {
      const context = { ...trustedTestContext(), ...view, ...(holder === "guest" && identity) };
      const items = captions.map((text, i) => ({
        text,
        category: "action",
        eventIds: [i === 1 ? eventId : "other-" + i],
      }));
      let input = "";
      const strip = await worldTurn(
        {
          store: () => make,
          retain: (start) => start(),
          settings: {
            paid: { allowanceMicrousd: 100, limitMicrousd: 10, making: { painter: {} } },
          },
          service: {
            fetch: async (_, init) => {
              input = String(init?.body);
              return new Response(
                JSON.stringify({ type: "image/png", alt: captions[1], spentMicrousd: 1 }) +
                  "\nimage",
              );
            },
          },
        },
        {
          scope: view,
          holder,
          answer: {},
          automatic: false,
          presents: "pictures",
          grant: async () => ({ allowed: ["comic_strip"], granted: ["comic_strip"] }),
          story: () =>
            story(
              {
                guestPerceptions: async () => ({
                  version: 1,
                  perceived: captions,
                  speech: [],
                  items,
                }),
                notebook: async () => ({
                  version: 1,
                  entries: items.map(({ text, eventIds }) => ({
                    kind: "perceived" as const,
                    at: "0",
                    about: [],
                    text,
                    eventId: eventIds[0]!,
                  })),
                }),
              },
              view,
              context,
            ),
        },
        "strip",
      );
      expect(strip.content[0]).toEqual({
        type: "text",
        _meta: { alt: captions[1] },
        text: "Picture description: " + captions[1],
      });
      expect(JSON.parse(input).chain.moments).toEqual(captions.map((caption) => ({ caption })));
      expect(input).not.toContain(eventId);
      expect(
        await sql(
          `SELECT array_to_string(things, ',') FROM clockgrove.world_media WHERE holder='${holder}' AND frame IS NOT NULL`,
        ),
      ).toBe(hand.thing);
    }
    // The thing stays while the world still keeps its item, and leaves once that is erased.
    expect(
      (await submit("early", { thing: hand.thing }, null, identity, "visitor.withdraw")).value,
    ).toMatchObject({ refusal: { code: "unavailable" } });
    for (const { item, thing } of brought) {
      const place = { tenantId, worldId, timelineId, spaceId: route.spaceId };
      const forget = () =>
        withClient(fixture.environment, (client) =>
          withClientTransaction(client, { authorization }, () =>
            forgetBroughtMedia(client, authorization, place, item),
          ),
        );
      // Only a deletion that was begun, so allowed, forgets anything.
      await expect(forget()).rejects.toMatchObject({ code: "42501" });
      expect(
        await withClient(fixture.environment, (client) =>
          beginMediaDeletion(client, authorization, place, item),
        ),
      ).toBe(true);
      // Asked twice, it forgets the same.
      const forgotten = { brought: { item, thing, here: true, elsewhere: false }, stored: [] };
      if (item === hand.item) {
        const late = await make({ ...radio, moment: "late" }, async () => {
          expect(await forget()).toMatchObject(forgotten);
          return play();
        });
        expect(late.status).toBe("superseded");
        expect(await collect()).toEqual({ status: "refused" });
        expect((await make(radio, play)).status).toBe("refused");
        expect(await sql("SELECT count(*) FROM clockgrove.world_media")).toBe("0");
      }
      expect([await forget(), await forget()]).toMatchObject([forgotten, forgotten]);
      const gone = await act(`withdraw-${thing}`, { thing }, "visitor.withdraw");
      expect(gone.events.map(({ type }) => type)).toEqual([VISITOR_WITHDRAWN]);
      // Its cause is on it: the caller's command and who they are; and only ids are recorded.
      expect(gone.events[0]!.attribution).toMatchObject(identity);
      expect(gone.events[0]!.payload).toEqual({
        objectId: thing,
        mediaId: item,
        by: "bringer",
        spaceId: "beacon.hall",
        revision: revision.toString(),
        simulationTime: expect.any(String),
      });
      expect(
        (await submit(`again-${thing}`, { thing }, null, identity, "visitor.withdraw")).value,
      ).toMatchObject({ refusal: { code: "absent" } });
    }
    // A prompt stored late, too large for its row, whose turn never claimed it.
    const late = `late:prompt:run-${randomUUID()}`;
    const hash = "a".repeat(64);
    const key = `durable/${Buffer.from(tenantId).toString("hex")}/sha256/${hash}`;
    await sql(`ALTER TABLE clockgrove.conversation_sessions DISABLE TRIGGER USER;
      INSERT INTO clockgrove.conversation_sessions (tenant_id,session_id,world_id,timeline_id,partition_id,space_id,actor_id,voice_mode)
        VALUES ('${tenantId}','late','${worldId}','${timelineId}','${route.partitionId}','${route.spaceId}','beacon.master','cognitive');
      ALTER TABLE clockgrove.conversation_sessions ENABLE TRIGGER USER;
      INSERT INTO clockgrove.artifact_data_keys (tenant_id,world_id,privacy_class,key_version,kek_id,wrapped_key)
        VALUES ('${tenantId}','${worldId}','conversation',1,'kek',decode(repeat('00',61),'hex'));
      INSERT INTO clockgrove.artifact_references (tenant_id,world_id,timeline_id,partition_id,space_id,artifact_id,
          content_hash,media_type,storage_key,byte_length,privacy_class,retention_class,encryption,data_key_version,created_at)
        VALUES ('${tenantId}','${worldId}','${timelineId}','${route.partitionId}','${route.spaceId}','${late}',
          'sha256:${hash}','application/json','${key}',200000,'conversation','durable','aes-256-gcm-v1',1,now()-interval '20 minutes')`);
    const deleted: string[] = [];
    const sweep = () =>
      sweepDeletedMedia({
        HYPERDRIVE: { connectionString: connectionString(fixture.environment) },
        ARTIFACTS_BUCKET: { delete: async (gone: string) => void deleted.push(gone) },
      } as unknown as Parameters<typeof sweepDeletedMedia>[0]);
    expect(await sweep()).toEqual({ objects: 0 });
    await sql("UPDATE clockgrove.media_forgettings SET forgotten_at=now()-interval '2 hours'");
    expect(await sweep()).toEqual({ objects: 1 });
    expect(await sweep()).toEqual({ objects: 0 });
    expect(deleted).toEqual([key]);
    // The bringer's hands hold only what wasn't deleted.
    expect((await act("drop-kept", { kind: "drop", objectId: kept.thing })).value).toMatchObject({
      inventory: [],
    });

    const after = await replayed();
    expect(text(after.state)).toBe(text(after.committed));
    for (const { thing } of brought) expect(text(after.state)).not.toContain(thing);
    expect(text(after.state)).toContain(kept.thing);
    expect(after.state.entities.find(({ objectId }) => objectId === torn.thing)).toMatchObject({
      useCondition: { broken: true },
    });
    // The past before the deletions folds to the same bytes, from the same bytes.
    expect(text((await replayed(whole.head)).state)).toBe(undeleted);
    expect(await journal(whole.head)).toBe(record);

    await withClient(fixture.environment, async (client) => {
      // The scene feed and the rule pass fold the deletions too.
      let scene: typeof after.state | undefined;
      for await (const _ of sceneHistory(
        client,
        authorization,
        { ...target, ...route, ...identity },
        undefined,
        0n,
        after.head,
        { describe: false, cues: [] },
        (state) => void (scene = state as typeof after.state),
      ));
      expect(scene?.revision).toBe(after.state.revision);
      const ids = scene?.entities.map(({ objectId }) => objectId);
      expect(ids).toContain(kept.thing);
      for (const { thing } of brought) expect(ids).not.toContain(thing);
      const artifacts = new PostgreSqlArtifactStore(client);
      const reached: { state?: RulePassState } = {};
      const owner = { reached, submit: () => Promise.reject(new Error("unexpected rule command")) };
      const pass = (partitionSequence: bigint) =>
        recordCommittedRuleFirings(client, artifacts, { scope, partitionSequence }, owner, false);
      while ((await pass(whole.head)).continue);
      const { packContentHash } = (await new PostgreSqlSnapshotStore(client).readCommitted(
        system,
        scope,
      ))!;
      reached.state = {
        scope,
        line: scope.timelineId,
        packHash: packContentHash,
        coveredSequence: whole.head,
        state: whole.state,
      };
      while ((await pass(after.head)).continue);
      expect(reached.state.coveredSequence).toBe(after.head);
      expect(text(reached.state.state)).toBe(text(after.state));
      await createPartitionSnapshot(system, scope, {
        snapshots: new PostgreSqlSnapshotStore(client),
        artifacts,
      });
    });
    // From a snapshot taken after the deletions, the same.
    expect(text((await replayed()).state)).toBe(text(after.state));

    // A thing answered more often than one telling holds: every link is told, a page at a time.
    const answers: string[] = [];
    for (let n = 1; n <= 21; n++) {
      const { thing } = await bring(`reply-${n}`, "photo");
      await act(`reply-${n}`, { target: kept.thing, with: thing }, "visitor.reply");
      answers.push(thing);
    }
    const told = (before?: string) =>
      withClient(fixture.environment, (client) =>
        thingLeavings(
          client,
          authorization,
          { ...target, ...route, ...identity },
          kept.thing,
          after.head + 1_000n,
          before,
        ),
      );
    const latest = await told();
    expect(latest.marks.map(({ other }) => other)).toEqual(answers.slice(1));
    const first = await told(latest.earlier);
    expect(first.marks.map(({ act: done, other }) => [done, other])).toEqual([
      ["written", null],
      ["answered", answers[0]],
    ]);
    expect(first.earlier).toBeUndefined();
  });
});
