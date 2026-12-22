import { mediaReceipt, VISITOR_MEDIA } from "@clockgrove/application";
import { decodeOpaqueId } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import { parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { readScenePerceptions } from "../src/scene-perceptions.js";
import { testPlayerCaller } from "./trusted-context.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

const transcript = "Day nine. The river took the lower passage.";

it("plays a found recording in reach and in light, and every visitor in the room hears it", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, sql, identity, target, route, authorization, policy } = await visitorFixture(
      fixture,
      "media",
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
    const read = (visitor: typeof identity, position: { cursor: string }) =>
      withClient(fixture.environment, (client) =>
        readScenePerceptions(
          client,
          new PostgreSqlWorldOwnerReader(client),
          constructTrustedExecutionContext({
            version: 1,
            ...scope,
            ...visitor,
            ...testPlayerCaller,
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
      media: { kind: "recording", text: transcript, assetId: "beacon.tape-01" },
    };
    expect(heard).toMatchObject([[perception], [perception], []]);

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
