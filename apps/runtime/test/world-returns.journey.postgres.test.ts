// test-tier: 1
// test-seconds: 24
// test-claim: Worlds stay listed through passage and a choice or guest pass follows the party to its destination.
// test-reason: Requires a real dispatch held between departure and arrival, both place owners and the guest issuer.
import { decodeOpaqueId } from "@clockgrove/contracts";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import type { LocalDatabaseFixture } from "../local/world.js";
import { deliverPlaceMessages, readPlaceMessages } from "../src/place-messages.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { guestScope, guestWorlds } from "./guest-shared-world.js";
import { truthOf } from "./world-fixture.js";

for (const town of [true, false])
  it(`keeps the ${town ? "town" : "private world"} through passage and resumes the leader and follower`, async ({
    onTestFinished,
  }) => {
    const start = await guestWorlds(onTestFinished);
    await withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
      const waiting = Promise.withResolvers<void>();
      const tower = "beacon.tower";
      const {
        world,
        call,
        close,
        fixture: live,
      } = await start("returns", true, undefined, {
        database: { fixture, mode: "provision", manualReactions: true },
        time: "play",
        onRuntimeLog(message) {
          if (message.includes("world_catching_up")) waiting.resolve();
        },
        steadyWeather: true,
        modelsOff: true,
        policy: { steppedOutBody: "follow", privateGuests: !town },
        behavior: {
          places: [
            { placeId: "beacon.below", spaces: ["beacon.gallery", "beacon.hall", "beacon.store"] },
            { placeId: "beacon.above", spaces: [tower] },
          ],
        },
      });
      try {
        const play = async (name: string, args = {}) => (await call(name, args)).value;
        const leader = town ? await play("play_join") : await play("play_start", { time: "play" });
        const worldId = town ? world.scope.worldId : leader.world.worldId;
        const follower = await play("play_join", town ? {} : { invitation: leader.invitation });
        const { token } = follower;
        expect(
          (await play("play_leave", { token, stepOut: true, follow: leader.personaId })).outcome,
        ).toMatchObject({ status: "committed" });
        const { pass } = await play("make_pass", { token });
        expect(
          (await play("play_act", { token: leader.token, action: { kind: "go", exit: "north" } }))
            .look.place.id,
        ).toBe("beacon.gallery");
        const moved = await play("play_act", {
          token: leader.token,
          action: { kind: "go", exit: "up" },
        });
        expect(moved.outcome).toMatchObject({ crossing: { spaceId: tower } });
        const list = async (token: string) => (await play("play_worlds", { token })).worlds;
        expect(await list(leader.token)).toMatchObject([{ worldId }]);
        const travelling = await list(token);
        expect(travelling).toMatchObject([{ worldId }]);
        // A plot look defers news. Hold arrival until the first read asks to retry.
        const pending = play("play_look", { token: moved.token, plot: {} });
        await Promise.race([waiting.promise, pending]);
        const dispatch = await truthOf(fixture)(
          "SELECT command_id FROM clockgrove.events WHERE event_type='place.departed' ORDER BY journal_position DESC LIMIT 1",
        );
        const owner = new PostgreSqlCommandOwner(live!.runtime);
        await deliverPlaceMessages(
          (after) =>
            readPlaceMessages(
              live!.runtime,
              decodeOpaqueId(world.scope.tenantId, "TenantId"),
              dispatch + ":dispatch:world-reactions",
              after,
            ),
          (scope, message) => owner.answerPlace(scope, message, () => BigInt(Date.now())),
        );
        const upstairs = await pending;
        expect(upstairs.look?.place.id, upstairs.error).toBe(tower);
        const back = await play("use_pass", { pass });
        expect(back.look?.place.id).toBe(tower);
        expect(await guestScope(world.origin, back.token)).toMatchObject({
          worldId,
          spaceId: tower,
        });
        for (const choice of [
          { token, worldName: travelling[0].name },
          { token: leader.token, worldId },
        ]) {
          const joined = await play("play_join", choice);
          expect(joined.look?.place.id).toBe(tower);
          expect(await guestScope(world.origin, joined.token)).toMatchObject({
            worldId,
            spaceId: tower,
          });
        }
        expect(await list(token)).toMatchObject([{ worldId }]);
      } finally {
        await close();
      }
    });
  });
