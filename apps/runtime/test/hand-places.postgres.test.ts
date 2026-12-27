// test-tier: 0
// test-seconds: 8
// test-claim: Private notices precede travel, refusal restores each hand and a round trip respects all three pack rules.
import { decodeCanonicalNode } from "@clockgrove/application";
import { decodeOpaqueId, decodePrivacyCeiling } from "@clockgrove/contracts";
import type { PrivateHoldings } from "@clockgrove/domain";
import { holdingView } from "@clockgrove/kernel";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { placeOwners } from "./places-fixture.js";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";

it("warns privately, restores a refused hand and honours keep, return and carry", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { sql, provisioned, submit, identity, policy } = await visitorFixture(
      fixture,
      "places",
      undefined,
      false,
      async (source) => {
        const path = "policies/visitors.json";
        const holdings = ["keep", "return", "carry"].map((crossing) => ({
          id: crossing,
          crossing,
          stream: source.manifest.randomStreams[0].name,
          outside: "nothing",
          deal: 1,
          pieces: ["red", "blue", "gold"].map((color) => ({
            id: `secret-${crossing}-${color}`,
            name: color,
          })),
        }));
        const bytes = encodeResource({
          ...(decodeResource(source.resources[path]!, path) as object),
          holdings,
        });
        source.resources[path] = bytes;
        source.manifest.policies.find((entry: { path: string }) => entry.path === path).sha256 =
          await sha256Hex(bytes);
      },
    );
    const above = {
      ...identity,
      worldMembershipId: decodeOpaqueId("reader-above", "WorldMembershipId"),
      personaId: decodeOpaqueId("reader-tower", "WorldPersonaId"),
    };
    await sql(`INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
 SELECT tenant_id,world_id,timeline_id,'beacon.store',principal_id,'reader-above','reader-tower',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader'`);
    const read = async (place = "below") => {
      const [row] = JSON.parse(
        await sql(
          `SELECT json_agg(json_build_object('document', document,'revision',revision::text)) FROM clockgrove.partition_states WHERE document::text LIKE '%beacon.${place}%'`,
        ),
      );
      const { header } = decodeCanonicalNode(row.document) as {
        header: { state: { privateHoldings?: PrivateHoldings } };
      };
      return { held: header.state.privateHoldings, revision: BigInt(row.revision) };
    };
    const move = async (key: string, exit: string) => {
      const down = exit === "down";
      const { revision } = await read(down ? "above" : "below");
      const result = await submit(
        key,
        exit,
        revision,
        down ? above : identity,
        undefined,
        undefined,
        undefined,
        down ? decodeOpaqueId("beacon.tower", "SpaceId") : undefined,
      );
      expect(result.value, key).not.toHaveProperty("refusal");
    };
    await submit("joined");
    await move("gallery", "north");
    const initial = (await read()).held!;
    const own = holdingView(policy.holdings, initial, identity, [], true);
    expect(own?.crossing).toEqual([
      {
        holdingId: "keep",
        disposition: "keep",
        notice: "If you cross to another place, your hand will stay here until you return.",
        private: true,
      },
      {
        holdingId: "return",
        disposition: "return",
        notice: "If you cross to another place, your hand will go back to the deck.",
        private: true,
      },
      {
        holdingId: "carry",
        disposition: "carry",
        notice: "If you cross to another place, your hand will come with you.",
        private: true,
      },
    ]);
    expect(
      holdingView(policy.holdings, initial, above, [{ ...identity, name: "Reader" }], true),
    ).toBeUndefined();
    const hand = (held: PrivateHoldings, id: string) =>
      held.find((deck) => deck.holding === id)!.hands.find((one) => one.principalId === "reader")!;
    const carried = hand(initial, "carry").pieces;
    await withClient(fixture.environment, async (client) => {
      const { answer, messages, deliver } = placeOwners(client, provisioned, sql);
      await move("refused", "up");
      const [out] = await messages("refused");
      const revoke = (value: string) =>
        sql(
          `UPDATE clockgrove.world_memberships SET revoked_at=${value} WHERE space_id='beacon.store' AND principal_id='reader'`,
        );
      await revoke("now()");
      await answer(out!.scope, out!.message);
      await deliver();
      expect((await read()).held).toEqual(initial);
      expect((await read("above")).held).toBeUndefined();
      await revoke("NULL");
      await move("accepted", "up");
      // Another deal before delivery must not consume any reserved piece.
      await sql(`INSERT INTO clockgrove.tenant_principals(tenant_id,principal_id) SELECT tenant_id,'bo' FROM clockgrove.worlds;
        INSERT INTO clockgrove.world_memberships(tenant_id,world_id,timeline_id,space_id,principal_id,membership_id,persona_id,roles,grants,privacy_ceiling,committed_at)
        SELECT tenant_id,world_id,timeline_id,space_id,'bo','bo-member','bo-persona',roles,grants,privacy_ceiling,now() FROM clockgrove.world_memberships WHERE principal_id='reader' AND space_id!='beacon.store'`);
      const joined = await submit("bo-joined", undefined, null, {
        principalId: decodeOpaqueId("bo", "PrincipalId"),
        worldMembershipId: decodeOpaqueId("bo-member", "WorldMembershipId"),
        personaId: decodeOpaqueId("bo-persona", "WorldPersonaId"),
      });
      expect(joined.value).not.toHaveProperty("refusal");
      const pending = (await read()).held!;
      for (const deck of pending) {
        expect(deck.hands[1]?.pieces).toEqual(
          initial.find((one) => one.holding === deck.holding)!.pile.slice(0, 1),
        );
      }
      await deliver();
      const there = (await read("above")).held!;
      expect(hand(there, "carry")).toEqual({ ...above, for: "holder", pieces: carried });
      expect(there.find((deck) => deck.holding === "carry")!.pile).not.toContain(carried[0]);
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.events WHERE event_type LIKE 'place.%' AND payload::text LIKE '%secret-%'",
        ),
      ).toBe("0");
      const partitionId = await sql(
        "SELECT partition_id FROM clockgrove.partition_states WHERE space_id='beacon.store'",
      );
      Object.assign(provisioned.partition.route, {
        partitionId,
        spaceId: "beacon.store",
        streamId: partitionId + ":stream",
      });
      await move("home", "down");
      await deliver();
      const home = (await read()).held!;
      expect(hand(home, "keep")).toEqual(hand(initial, "keep"));
      expect(hand(home, "carry")).toEqual(hand(initial, "carry"));
      expect(hand(home, "return").pieces).toEqual(
        initial.find((one) => one.holding === "return")!.pile.slice(1),
      );
      expect(home.find((one) => one.holding === "return")!.pile).toEqual(
        hand(initial, "return").pieces,
      );
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.events WHERE event_type='visitor.holding' AND payload->>'action'='released' AND payload->>'holding'='return'",
        ),
      ).toBe("1");
      // Recovery reads the private facts too, unlike a visitor's public event range.
      const { records, replay } = placeOwners(
        client,
        {
          ...provisioned,
          authorization: {
            ...provisioned.authorization,
            privacyCeiling: decodePrivacyCeiling({
              version: 1,
              allowedCategories: ["public_scene", "operator_evidence"],
            }),
          },
        },
        sql,
      );
      for (const [mismatches] of await replay(await records())) expect(mismatches).toEqual([]);
    });
  });
}, 60_000);
