// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 6
// test-claim: A player's own bring puts their checked photo into their hands as a new thing,
//  once, which they then put down, pick up, hide in a container, take out and give; replay from
//  birth holds it; and the journal records only its id, the media id, the bringer, the place and
//  the words' SHA-256, so a photo and a recording sent through the checker, as sent and as the bucket
//  keeps them, their words and a file name are in no table but the words' own row, no snapshot
//  and no log.
import { createHash } from "node:crypto";
import { inspect } from "node:util";
import {
  broughtObjectId,
  createPartitionSnapshot,
  decodePartitionState,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  replayToSequence,
  VISITOR_BROUGHT,
  worldStateHash,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlArtifactStore,
  PostgreSqlJournalRangeSource,
  PostgreSqlSnapshotStore,
  PostgreSqlWorldProvisioningStore,
} from "@clockgrove/persistence";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { type RulePassState, recordCommittedRuleFirings } from "../src/rule-firings.js";
import { sceneHistory } from "../src/scene-perception-history.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { passFile, standInMedia } from "./player-media-stand-in.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

// What the checker passed, planted so that any copy of it outside the words' own row is found.
const description = "A shop sign reads PLANTED-DESCRIPTION-6153";
const transcript = "PLANTED-TRANSCRIPT-2209 meet me by the lamp";
const fileName = "PLANTED-FILENAME-IMG_4471.HEIC";
const pictureBytes = "PLANTED-PICTURE-BYTES-5310";
const recordingBytes = "PLANTED-RECORDING-BYTES-8842";
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

/** How bytes read inside a row or a log line: as text, as hex, or as base64 at any alignment. */
const spellings = (bytes: Buffer, text?: string) => [
  ...(text === undefined ? [] : [text]),
  bytes.toString("hex"),
  ...[0, 1, 2].map((skip) => {
    const rest = bytes.subarray(skip);
    return rest.subarray(0, rest.length - (rest.length % 3)).toString("base64");
  }),
];

it("brings a passed photo into its player's hands as a thing they carry, hide, put down and give, and records only its ids, place and words' fingerprint", async () => {
  const logged: string[] = [];
  const line = (value: unknown) =>
    ArrayBuffer.isView(value)
      ? Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("hex")
      : inspect(value, { depth: null, maxArrayLength: null, maxStringLength: null });
  for (const method of ["log", "info", "warn", "error", "debug"] as const)
    vi.spyOn(console, method).mockImplementation((...args) => void logged.push(...args.map(line)));
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, sql, identity, target, route, authorization } = await visitorFixture(
      fixture,
      "bringing",
    );
    const alice = {
      principalId: decodeOpaqueId("alice", "PrincipalId"),
      worldMembershipId: decodeOpaqueId("alice-member", "WorldMembershipId"),
      personaId: decodeOpaqueId("alice-persona", "WorldPersonaId"),
    };
    await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','alice');
      INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
      SELECT tenant_id,world_id,timeline_id,space_id,'alice','alice-member','alice-persona',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);

    const uploads = standInMedia((kind) => (kind === "photo" ? description : transcript));
    const uploadScope = { ...target, spaceId: route.spaceId };
    const connect: Parameters<typeof passFile>[1] = (run) => withClient(fixture.environment, run);
    const photoFile = Buffer.from(pictureBytes);
    const soundFile = Buffer.from(recordingBytes);
    // With no filter that asks a model, a photo needs six calls and a recording two. This leaves just that.
    await sql(`INSERT INTO clockgrove.usage_budgets (tenant_id, world_id, timeline_id, space_id, scope,
        category, quantity, period, max_quantity, principal_id)
      VALUES ('${target.tenantId}', '${target.worldId}', '${target.timelineId}', '${route.spaceId}', 'world',
        'model_call', 'calls', 'total', 6, 'reader')`);
    const photo = await passFile(
      uploads,
      connect,
      uploadScope,
      authorization,
      "photo",
      "words",
      photoFile,
    );
    await sql("UPDATE clockgrove.usage_budgets SET max_quantity = 8");
    const sound = await passFile(
      uploads,
      connect,
      uploadScope,
      authorization,
      "sound",
      "file",
      soundFile,
    );
    expect(uploads.intakes.map(({ policy }) => policy.limitCalls)).toEqual([6, 2]);
    await sql("UPDATE clockgrove.usage_budgets SET max_quantity = 1000");
    expect(uploads.files.has(photo)).toBe(false);
    const keptRecording = uploads.files.get(sound)!.bytes;
    await submit("join");
    await submit("alice-join", undefined, null, alice);
    const bring = (key: string, item: string, actor = identity, extra = {}) =>
      submit(key, { item, ...extra }, null, actor, "visitor.bring");
    const revisionOf = (result: { value: unknown }) =>
      BigInt((result.value as { revision: string }).revision);

    // Only the player's own passed item, once, and nothing but its id in the command.
    for (const [key, extra] of Object.entries({
      named: { fileName },
      pictured: { file: photoFile.toString("base64") },
      recorded: { file: soundFile.toString("base64") },
    }))
      await expect(bring(key, photo, identity, extra)).rejects.toThrow();
    for (const [key, item, actor] of [
      ["unknown", "11111111-2222-4333-8444-555555555555", identity],
      ["not-hers", photo, alice],
    ] as const)
      expect((await bring(key, item, actor)).value).toMatchObject({
        status: "refused",
        refusal: { code: "absent", path: "payload" },
      });

    const before = await sql("SELECT revision FROM clockgrove.partition_states");
    const brought = await bring("bring", photo);
    const objectId = broughtObjectId(photo);
    expect(brought.events.map(({ type }) => type)).toEqual([VISITOR_BROUGHT]);
    // The bring is the thing's cause: its command and the player's attribution.
    expect(brought.events[0]).toMatchObject({
      commandId: brought.events[0]!.commandId,
      attribution: { personaId: identity.personaId, principalId: identity.principalId },
    });
    expect(brought.events[0]!.payload).toEqual({
      objectId,
      mediaId: photo,
      mediaKind: "photo",
      personaId: identity.personaId,
      spaceId: "beacon.hall",
      frameId: "frame-hall",
      wordsSha256: sha256(description),
      revision: (BigInt(before.trim()) + 1n).toString(),
      simulationTime: expect.any(String),
    });
    expect(brought.value).toMatchObject({ status: "committed", brought: objectId });
    expect((await bring("again", photo)).value).toMatchObject({
      refusal: { code: "unavailable", reason: "That is already in the world." },
    });

    // In the player's hands, it is carried, hidden, put down and given like anything else.
    let revision = revisionOf(brought);
    const move = async (key: string, action: object, actor = identity) => {
      const result = await submit(key, action, revision, actor);
      expect(result.value).toMatchObject({ status: "committed" });
      revision = revisionOf(result);
      return result.value;
    };
    const chest = "beacon.chest";
    expect(await move("drop", { kind: "drop", objectId })).toMatchObject({ inventory: [] });
    expect(await move("pickup", { kind: "pickup", objectId })).toMatchObject({
      inventory: [objectId],
    });
    expect(
      await move("hide", { kind: "placeInContainer", objectId, containerId: chest }),
    ).toMatchObject({ inventory: [] });
    expect(
      await move("unhide", { kind: "removeFromContainer", objectId, containerId: chest }),
    ).toMatchObject({ inventory: [objectId] });
    const gift = {
      kind: "give",
      objectId,
      recipient: { kind: "persona", personaId: alice.personaId },
    };
    const offered = await move("give", gift);
    expect(offered).toMatchObject({ inventory: [objectId] });
    expect(
      await move(
        "accept",
        { kind: "accept-gift", giftId: (offered as { giftId?: string }).giftId },
        alice,
      ),
    ).toMatchObject({ inventory: [objectId] });
    expect(await move("carry", { kind: "drop", objectId }, alice)).toMatchObject({ inventory: [] });

    // Put down, it is seen in the room like any other thing, named for what the rules say it becomes.
    const look = await withClient(fixture.environment, (client) => {
      const { tenantId, worldId, timelineId } = target;
      const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
      return new PostgreSqlCommandOwner(client).look(
        scope,
        constructTrustedExecutionContext({
          version: 1,
          ...scope,
          ...identity,
          ...testPlayerCaller,
          roles: ["member"],
          grants: ["runtime:world-command"],
          privacyCeiling: authorization.privacyCeiling,
          correlationId: "look",
          requestId: "look",
          codeVersion: "test",
          protocolVersion: 1,
        }),
      );
    });
    expect(JSON.stringify(look)).toContain(
      JSON.stringify({
        id: objectId,
        name: "Print",
        description: "A print a visitor brought into the world.",
      }),
    );

    const heard = await bring("sound", sound);
    expect(heard.events[0]!.payload).toMatchObject({
      mediaKind: "sound",
      wordsSha256: sha256(transcript),
    });

    // A replay from birth holds both things, at the state the commands left.
    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, partitionId: route.partitionId };
    const system = {
      tenantId,
      principalId: decodeOpaqueId(`system:world:${worldId}`, "PrincipalId"),
      privacyCeiling: { version: 1 as const, allowedCategories: ["public_scene" as const] },
    };
    await withClient(fixture.environment, async (client) => {
      const snapshots = new PostgreSqlSnapshotStore(client);
      const committed = await snapshots.readCommitted(system, scope);
      const replay = await replayToSequence(
        system,
        scope,
        committed!.coveredPartitionSequence,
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
      expect(replay.state.entities.map((entity) => entity.objectId)).toEqual(
        expect.arrayContaining([objectId, broughtObjectId(sound)]),
      );
      expect(worldStateHash(replay.state)).toBe(
        worldStateHash(decodePartitionState(committed!.stored).state),
      );

      // The scene feed and the rule pass fold the bring too, so the moves after it replay on the
      // state that holds the thing.
      const head = heard.events[0]!.partitionSequence;
      let scene: { revision: bigint; entities: readonly { objectId: string }[] } | undefined;
      for await (const _ of sceneHistory(
        client,
        authorization,
        { ...target, ...route, ...identity },
        undefined,
        0n,
        head,
        { describe: false, cues: [] },
        (state) => void (scene = state),
      ));
      expect(scene?.revision).toBe(replay.state.revision);
      expect(scene?.entities.map((entity) => entity.objectId)).toEqual(
        expect.arrayContaining([objectId, broughtObjectId(sound)]),
      );
      const reached: { state?: RulePassState } = {};
      const owner = { reached, submit: () => Promise.reject(new Error("unexpected rule command")) };
      const artifacts = new PostgreSqlArtifactStore(client);
      const pass = (partitionSequence: bigint) =>
        recordCommittedRuleFirings(client, artifacts, { scope, partitionSequence }, owner, false);
      const beforeBring = brought.events[0]!.partitionSequence - 1n;
      while ((await pass(beforeBring)).continue);
      const atBring = await replayToSequence(
        system,
        scope,
        beforeBring,
        committed!.packContentHash,
        {
          events: new JournalRangeReader(
            new PostgreSqlJournalRangeSource(client, system),
            JOURNAL_EVENT_REGISTRY,
          ),
          snapshots,
          artifacts,
          birth: new PostgreSqlWorldProvisioningStore(client),
          decodeResource,
        },
      );
      reached.state = {
        scope,
        line: scope.timelineId,
        packHash: committed!.packContentHash,
        coveredSequence: beforeBring,
        state: atBring.state,
      };
      while ((await pass(head)).continue);
      expect(reached.state.coveredSequence).toBe(head);
      expect(worldStateHash(reached.state.state)).toBe(worldStateHash(replay.state));
      await createPartitionSnapshot(system, scope, {
        snapshots,
        artifacts: new PostgreSqlArtifactStore(client),
      });
    });

    // Nothing of the picture, the sound, the words or the file's name is anywhere but the words'
    // own erasable row: not in the journal, the snapshot, any other table or the logs.
    expect(Number(await sql("SELECT count(*) FROM clockgrove.snapshots"))).toBeGreaterThan(0);
    const planted = [description, transcript, fileName, pictureBytes, recordingBytes];
    const needles = [
      ...planted.flatMap((text) => spellings(Buffer.from(text), text)),
      ...spellings(keptRecording),
    ];
    const found = await sql(`CREATE FUNCTION pg_temp.hits(needles text[]) RETURNS text
      LANGUAGE plpgsql AS $$ DECLARE t record; n bigint; hits text := ''; BEGIN
      FOR t IN SELECT table_schema, table_name FROM information_schema.tables
        WHERE table_schema NOT IN ('pg_catalog','information_schema') AND table_type='BASE TABLE'
          AND NOT (table_schema='clockgrove' AND table_name='media_items') LOOP
        EXECUTE format('SELECT count(*) FROM %I.%I x WHERE EXISTS
          (SELECT 1 FROM unnest($1) needle WHERE strpos(x::text, needle) > 0)',
          t.table_schema, t.table_name) INTO n USING needles;
        IF n > 0 THEN hits := hits || t.table_name || ' '; END IF;
      END LOOP;
      RETURN 'hits:' || hits; END $$;
      SELECT pg_temp.hits(ARRAY['${needles.join("','")}'])`);
    expect(found).toMatch(/hits:\s*$/u);
    expect(needles.filter((needle) => logged.some((text) => text.includes(needle)))).toEqual([]);
  });
});
