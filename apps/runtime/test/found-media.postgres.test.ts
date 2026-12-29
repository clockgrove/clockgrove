// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 2.3
// test-claim: A found recording that needs light refuses in the dark and out of reach, then plays
//   without changing the world, and both visitors in its room perceive its transcript but only a granted player gets its asset id
//   while a visitor in another room does not
import {
  inspectCommand,
  JOURNAL_EVENT_REGISTRY,
  JournalRangeReader,
  mediaReceipt,
  VISITOR_MEDIA,
} from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import {
  PostgreSqlJournalRangeSource,
  PostgreSqlPersistenceTransactionPort,
  PostgreSqlWorldOwnerReader,
} from "@clockgrove/persistence";
import { decodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { testPlayerCaller } from "./trusted-context.js";
import { putResource, visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

const transcript = "Day nine. The river took the lower passage.";

it("plays a found recording in reach and in light, and every visitor in the room hears it", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, sql, identity, target, route, authorization, policy } = await visitorFixture(
      fixture,
      "media",
      undefined,
      false,
      async (source) => {
        const path = "policies/visitors.json";
        const visitors = parseVisitorPolicy(decodeResource(source.resources[path]!, path));
        await putResource(source, "policies", path, { ...visitors, allowedMedia: ["voice"] });
      },
    );
    const member = (name: string) => ({
      principalId: decodeOpaqueId(name, "PrincipalId"),
      worldMembershipId: decodeOpaqueId(`${name}-member`, "WorldMembershipId"),
      personaId: decodeOpaqueId(`${name}-persona`, "WorldPersonaId"),
    });
    const alice = member("alice");
    const bob = member("bob");
    for (const name of ["alice", "bob"])
      await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) VALUES ('${target.tenantId}','${name}');
        INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,space_id,'${name}','${name}-member','${name}-persona',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    await sql(
      "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-observe')",
    );
    const play = (key: string, targetName: string, actor = identity) =>
      submit(key, { target: targetName }, null, actor, "visitor.play");
    await submit("join");
    await submit("alice-join", undefined, null, alice);
    await submit("bob-join", undefined, null, bob);

    // Too dark: the recording needs light, and the hall is dark until the hammer burns.
    const dark = await play("dark", "Chest");
    expect(dark).toMatchObject({
      outcome: "rejected",
      value: { status: "refused", refusal: { code: "too-dark", path: "payload" } },
      events: [],
    });
    await submit(
      "ignite",
      { action: { kind: "light", target: "beacon.hammer" } },
      null,
      identity,
      "visitor.sense",
    );
    await submit("bob-north", "north", null, bob);
    // Out of reach: the chest stays in the hall while bob stands in the gallery.
    const away = await play("away", "Chest", bob);
    expect(away).toMatchObject({
      outcome: "rejected",
      value: { status: "refused", refusal: { code: "unknown-target", path: "payload" } },
      events: [],
    });

    const { tenantId, worldId, timelineId } = target;
    const scope = { tenantId, worldId, timelineId, spaceId: route.spaceId };
    const read = (visitor: typeof identity, position: { cursor: string }, voice = true) =>
      withClient(fixture.environment, (client) =>
        readScenePerceptions(
          client,
          new PostgreSqlWorldOwnerReader(client),
          constructTrustedExecutionContext({
            version: 1,
            ...scope,
            ...visitor,
            ...testPlayerCaller,
            facts: voice ? { media: ["voice"] } : {},
            roles: ["member"],
            grants: ["runtime:world-command", "runtime:world-observe"],
            privacyCeiling: authorization.privacyCeiling,
            correlationId: "media",
            requestId: "media",
            codeVersion: "test",
            protocolVersion: 1,
          }),
          {
            principalId: visitor.principalId,
            acknowledgedRevision: null,
            connectionVersion: 1,
            audience: {
              ...scope,
              privacyClass: "public_scene",
              interest: { selection: null, conversation: false, operator: false },
            },
          },
          { describe: false, cues: [], ...position },
        ),
      );
    const visitors = [identity, alice, bob];
    const cursors = await Promise.all(
      visitors.map(async (visitor) => (await read(visitor, { cursor: "" })).cursor ?? ""),
    );
    const revision = () => sql("SELECT revision FROM clockgrove.partition_states");
    const before = await revision();

    const played = await play("play", "Chest");
    expect(played).toMatchObject({ outcome: "committed", value: { status: "committed" } });
    expect(played.events.map((event) => event.type)).toEqual([VISITOR_MEDIA]);
    expect(mediaReceipt(played.events[0]!).payload).toEqual({ kind: "recording" });
    expect(await revision()).toBe(before);
    // Inspection keeps the receipt's view: the words reach others only through the feed's checks.
    const inspected = await withClient(fixture.environment, (client) =>
      inspectCommand(authorization, played.events[0]!.commandId, {
        transactions: new PostgreSqlPersistenceTransactionPort(client),
        events: (reader) =>
          new JournalRangeReader(
            new PostgreSqlJournalRangeSource(client, reader),
            JOURNAL_EVENT_REGISTRY,
          ),
      }),
    );
    expect(inspected.events.map(({ type, payload }) => ({ type, payload }))).toEqual([
      { type: VISITOR_MEDIA, payload: { kind: "recording" } },
    ]);
    expect(inspected.receipt).not.toHaveProperty("result");

    const heard = await Promise.all(
      visitors.map(async (visitor, index) =>
        (await read(visitor, { cursor: cursors[index]! })).frames.filter(
          (frame) => "resolverVersion" in frame && frame.resolverVersion === "visitor-media@1",
        ),
      ),
    );
    const perception = {
      type: "perception",
      resolverVersion: "visitor-media@1",
      reasonCode: "space-contents",
      modality: "sound",
      spaceId: "beacon.hall",
      detailLevel: "full",
      description: `A recording plays: ${transcript}`,
      targetId: "beacon.chest",
      media: { kind: "recording", text: transcript },
    };
    expect(heard).toMatchObject([
      [{ ...perception, media: { ...perception.media, assetId: "beacon.tape-01" } }],
      [{ ...perception, description: `A visitor plays a recording: ${transcript}` }],
      [],
    ]);

    expect(heard[1]![0]).not.toHaveProperty("media.assetId");
    const ungranted = (await read(identity, { cursor: cursors[0]! }, false)).frames.find(
      (frame) => "resolverVersion" in frame && frame.resolverVersion === "visitor-media@1",
    );
    expect(ungranted).toMatchObject(perception);
    expect(ungranted).not.toHaveProperty("media.assetId");

    // Something that holds no media is an ordinary refusal, recorded like any visitor denial.
    expect(await play("not-media", "beacon.hammer")).toMatchObject({
      outcome: "rejected",
      value: { status: "refused", refusal: { code: "not-media", path: "payload" } },
      events: [],
    });

    // A discovered recording reaches every listener, but only its discoverer learns which thing it is.
    await submit("touch", { action: { kind: "touch" } }, null, identity, "visitor.sense");
    const desk = `visitor-object-${policy.entities.findIndex(({ id }) => id === "beacon.desk")}`;
    const listeners = [identity, alice];
    const marks = await Promise.all(
      listeners.map(async (visitor) => (await read(visitor, { cursor: "" })).cursor ?? ""),
    );
    expect(await play("desk", desk)).toMatchObject({ outcome: "committed" });
    const words = "Carved into the drawer: north is safe.";
    const [own, other] = await Promise.all(
      listeners.map(async (visitor, index) =>
        (await read(visitor, { cursor: marks[index]! })).frames.filter(
          (frame) => "resolverVersion" in frame && frame.resolverVersion === "visitor-media@1",
        ),
      ),
    );
    expect(own).toMatchObject([{ targetId: desk, media: { kind: "recording", text: words } }]);
    expect(other).toMatchObject([{ media: { kind: "recording", text: words } }]);
    expect(other![0]).not.toHaveProperty("targetId");

    // The engine checks only an asset id's form, never the file.
    const malformed = {
      ...policy,
      entities: policy.entities.map((item) =>
        item.id === "beacon.chest"
          ? { ...item, media: { kind: "recording", transcript, assetId: "not an id" } }
          : item,
      ),
    };
    expect(() => parseVisitorPolicy(malformed)).toThrow(
      expect.objectContaining({ code: "INVALID_IDENTITY" }),
    );
  });
});
