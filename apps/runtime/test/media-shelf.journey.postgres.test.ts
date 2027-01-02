// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 14
// test-claim: Painting asks share one town charge across holders, worlds and timelines, respecting privacy, erasure, grants, loss and explicit retries.

import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { RuntimeScope } from "../src/types.js";
import { type WorldMedia, worldTurn } from "../src/world-media.js";
import { worldMediaStore } from "../src/world-media-store.js";
import { holdMediaTime } from "./media-time.js";
import { PERSON, startPrivateWorld } from "./private-world-fixture.js";
import { art, recordedFactory } from "./recorded-factory.js";
import { withClient } from "./world-fixture.js";
import { forkAsFixtureMember } from "./world-owner/fork.js";
import { runNativeWorldOwnerJourney } from "./world-owner/native-harness.js";

it("shares the verified scene and settles each explicit attempt once", async () => {
  holdMediaTime();
  const readings: string[] = [];
  const { factory } = recordedFactory({ readings });
  await runNativeWorldOwnerJourney("fixture/reference", async (owner) => {
    const { sql, scope } = owner;
    const { tenantId, worldId } = scope;
    const first = await startPrivateWorld(owner);
    await sql("UPDATE clockgrove_birth.world_start_rules SET worlds_per_person=2");
    const started = await owner.request(
      "/v1/runtime/private-worlds/start",
      { version: 1, ...scope, key: "another", entry: "one" },
      PERSON,
    );
    expect(started.status).toBe(200);
    const second = (started.body as { world: typeof scope }).world;
    expect(second.worldId).not.toBe(first.scope.worldId);
    const charged = () =>
      sql("SELECT charged_microusd FROM clockgrove.rerun_budgets WHERE purpose='media'");
    const count = (where: string) =>
      sql(`SELECT count(*) FROM clockgrove.media_shelf WHERE kind='painting' AND (${where})`);
    const retained: Promise<unknown>[] = [];
    const cap = 2_000_000;
    let allowance = cap;
    let paints = 0;
    let busy = false;
    let misread = false;
    let failBoard = false;
    let timedOut = false;
    let permitted = true;
    let hold = Promise.withResolvers<void>();
    let running = Promise.withResolvers<void>();
    // Reuse identical verified command fixtures for the remaining database transitions.
    const frames = new Map<boolean, Uint8Array>();
    const media: WorldMedia = {
      settings: { paid: factory.mediaFactory.paid },
      store: (target) =>
        worldMediaStore((run) => withClient(owner.fixture.environment, run), target, allowance),
      retain: (start) => {
        const job = start();
        retained.push(job);
        return job;
      },
      service: {
        async fetch(url, init) {
          if (String(url).endsWith("/draw")) return new Response(null, { status: 503 });
          paints++;
          if (timedOut) return new Response(null, { status: 504 });
          if (busy) return new Response(null, { status: 503 });
          running.resolve();
          await hold.promise;
          const recorded = !failBoard && frames.get(misread);
          if (recorded) return new Response(new Uint8Array(recorded));
          if (!JSON.parse(String(init?.body)).qualifiedReader)
            readings.push(failBoard ? art.readings.cave : art.readings.board);
          readings.push(misread ? art.readings.caveMisread : art.readings.cave);
          const frame = await factory.mediaCommand("paint", Buffer.from(String(init?.body)), {
            gatewayKey: randomUUID(),
            signal: new AbortController().signal,
          });
          frames.set(misread, frame);
          return new Response(new Uint8Array(frame));
        },
      },
    };
    type Turn = Parameters<typeof worldTurn>[1];
    const ask = async (holder: string, target = scope, changes: Partial<Turn> = {}) =>
      (
        await worldTurn(
          media,
          {
            scope: target as RuntimeScope,
            holder,
            answer: art.cave[0],
            grant: async () => ({ allowed: ["picture"], granted: permitted ? ["picture"] : [] }),
            presents: "pictures",
            automatic: false,
            story: async () => [],
            ...changes,
          },
          "painting",
        )
      ).content;
    const words = (text: string, reason?: string) => [
      { type: "text", text, ...(reason && { _meta: { reason } }) },
    ];
    const pending = words("The world is still painting this scene. Look again to see it.");
    const opening = ask("alice", first.scope);
    expect(await Promise.race([running.promise, opening])).toBeUndefined();
    expect(await charged()).toBe("100000");
    expect(await ask("bob", second)).toEqual(pending);
    media.settings.pictureLookDigest = "other";
    allowance = 0;
    expect((await ask("alice", first.scope))[0]).toMatchObject({
      _meta: { reason: "depleted" },
      text: expect.stringContaining("none left for now"),
    });
    media.settings.pictureLookDigest = "";
    allowance = cap;
    expect(paints).toBe(1);
    permitted = false;
    hold.resolve();
    expect((await opening).some((part) => part.type === "image")).toBe(false);
    await Promise.all(retained);
    expect(await charged()).toBe("44000");
    expect((await ask("alice")).some((part) => part.type === "image")).toBe(false);
    permitted = true;
    const original = (await ask("bob", second))[1];
    expect(original?.type).toBe("image");
    const back = { ...art.cave[1], moves: 7, lightLeft: { ...art.cave[1].lightLeft, left: 2 } };
    expect((await ask("alice", first.scope, { answer: back }))[1]).toEqual(original);
    await sql(
      "UPDATE clockgrove.world_memberships SET grants=array_append(grants,'runtime:world-author') WHERE principal_id='principal-runtime'",
    );
    const { branchTimelineId } = await forkAsFixtureMember(owner, "painting-branch");
    expect((await ask("bob", { ...scope, timelineId: branchTimelineId }))[1]).toEqual(original);
    expect(paints).toBe(1);
    expect(await count(`holder IS NULL AND world_id='${worldId}'`)).toBe("1");

    allowance = 0;
    expect((await ask("alice"))[1]).toEqual(original);
    media.settings.pictureLookDigest = "another-look";
    expect(await ask("alice")).toEqual(
      words("Painting unavailable. There are none left for now. Try again later.", "depleted"),
    );
    expect(await count("true")).toBe("1");
    allowance = cap;
    busy = true;
    expect(await ask("alice")).toEqual(words("Painting unavailable. The world is busy.", "busy"));
    media.settings.pictureLookDigest = "";
    expect((await ask("alice"))[1]).toEqual(original);
    expect(await count("true")).toBe("1");
    expect(await charged()).toBe("44000");
    busy = false;

    media.settings.pictureLookDigest = "misread";
    misread = true;
    const failed = words(
      "Painting unavailable. The world couldn't verify the result.",
      "check-failed",
    );
    let notice = await ask("alice");
    if (notice[0]?.type === "text" && notice[0].text === pending[0]!.text) {
      await Promise.all(retained);
      notice = await ask("alice");
    }
    expect(notice[0]).toEqual(failed[0]);
    expect(await charged()).toBe("86000");
    expect((await ask("bob"))[0]).toEqual(failed[0]);
    expect(await charged()).toBe("86000");
    expect(paints).toBe(3);
    misread = false;
    expect((await ask("bob"))[1]?.type).toBe("image");
    expect(await charged()).toBe("130000");
    expect(paints).toBe(4);

    media.settings.pictureLookDigest = "lost";
    hold = Promise.withResolvers<void>();
    running = Promise.withResolvers<void>();
    const stalled = ask("alice");
    expect(await Promise.race([running.promise, stalled])).toBeUndefined();
    expect(await ask("bob")).toEqual(pending);
    await sql(
      "UPDATE clockgrove.media_shelf SET reserved_at=now()-interval '5 minutes' WHERE state='making'",
    );
    const late = hold;
    hold = Promise.withResolvers<void>();
    hold.resolve();
    expect((await ask("bob"))[1]?.type).toBe("image");
    late.resolve();
    await stalled;
    await Promise.all(retained);
    expect(await charged()).toBe("274000");

    media.settings.pictureLookDigest = "";
    const personal = (persona: string, things: string[], personas: string[] = []) => ({
      shelfPrivacy: { personal: true, persona, things, personas },
    });
    const alice = personal("a", ["rope"]);
    const bob = personal("b", ["rope"]);
    expect((await ask("alice", scope, alice))[1]?.type).toBe("image");
    expect((await ask("bob", scope, bob))[1]?.type).toBe("image");
    expect((await ask("alice", scope, alice))[1]?.type).toBe("image");
    expect((await ask("alice", scope, personal("a", ["other-rope"])))[1]).toEqual(original);
    expect(await count("'other-rope'=ANY(things)")).toBe("1");
    expect(await charged()).toBe("362000");
    expect(await count("'rope'=ANY(things)")).toBe("2");
    async function erase(kind: "thing" | "persona", id: string) {
      await sql(`BEGIN;
        SELECT set_config('app.tenant_id','${tenantId}',true),
          set_config('app.principal_id','system:world:${worldId}',true),
          set_config('app.privacy_ceiling','{"version":1,"allowedCategories":["operator_evidence"]}',true);
        SELECT clockgrove.delete_media_shelf_${kind}('${tenantId}','${worldId}','${id}');
        COMMIT`);
    }
    const hostForgettings = () =>
      sql(`SELECT count(*) FROM clockgrove.media_forgettings
           WHERE tenant_id='${tenantId}' AND world_id='${worldId}'`);
    const beforeErase = await hostForgettings();
    await erase("thing", "rope");
    expect(await hostForgettings()).toBe(beforeErase);
    expect(await count("'rope'=ANY(things)")).toBe("0");
    // The private game read this look before withdrawal, but reserves after it.
    expect((await ask("alice", scope, alice)).some((block) => block.type === "image")).toBe(false);
    expect(await count("'rope'=ANY(things)")).toBe("0");
    expect(await charged()).toBe("362000");
    await ask("alice", scope, personal("a", []));
    await ask("bob", scope, personal("b", [], ["a"]));
    expect(await count("holder IS NOT NULL")).toBe("2");
    await erase("persona", "a");
    expect(await count("holder IS NOT NULL")).toBe("0");
    await ask("alice", first.scope, alice);
    expect(await count("holder IS NOT NULL")).toBe("1");
    await sql(`BEGIN;
      SET LOCAL ROLE clockgrove_migrator;
      UPDATE clockgrove_birth.kept_worlds SET expiring=true
      WHERE tenant_id='${tenantId}' AND world_id='${first.scope.worldId}';
      SELECT clockgrove.delete_kept_worlds('${tenantId}',ARRAY['${first.scope.worldId}']);
      COMMIT`);
    expect(await count("holder IS NOT NULL")).toBe("0");
    expect(await count("holder IS NULL")).toBe("3");
    expect((await ask("bob", second))[1]).toEqual(original);
    expect(await charged()).toBe("494000");

    // A different successful ask by the same holder cannot supersede the first.
    media.settings.pictureLookDigest = "old";
    running = Promise.withResolvers<void>();
    hold = Promise.withResolvers<void>();
    const older = ask("alice");
    expect(await Promise.race([running.promise, older])).toBeUndefined();
    const resume = hold;
    hold = Promise.withResolvers<void>();
    hold.resolve();
    media.settings.pictureLookDigest = "new";
    expect((await ask("alice"))[1]).toEqual(original);
    resume.resolve();
    await older;
    await Promise.all(retained);
    media.settings.pictureLookDigest = "old";
    expect((await ask("alice"))[1]).toEqual(original);
    expect(await charged()).toBe("582000");
    const brought = personal("b", ["brought.photo"]);
    await ask("bob", scope, brought);
    expect(await count("'brought.photo'=ANY(things)")).toBe("1");
    await sql(`INSERT INTO clockgrove.media_forgettings(tenant_id,world_id,object_id)
      VALUES ('${tenantId}','${worldId}','brought.photo')`);
    expect(await count("'brought.photo'=ANY(things)")).toBe("0");
    expect((await ask("bob", scope, brought)).some((block) => block.type === "image")).toBe(false);
    expect(await charged()).toBe("626000");

    // A rejected board never reached the painter. Another visitor gets the same cause.
    await sql("DELETE FROM clockgrove.media_shelf WHERE kind='reader'");
    media.settings.pictureLookDigest = "board";
    failBoard = true;
    const beforeBoard = paints;
    const unavailable = words("Painting unavailable. It isn't available just now.", "unavailable");
    const board = await ask("alice");
    await Promise.all(retained);
    const delivered =
      board[0]?.type === "text" && board[0].text === pending[0]!.text ? await ask("alice") : board;
    expect(delivered[0]).toEqual(unavailable[0]);
    expect(await ask("bob")).toEqual(unavailable);
    expect(await count("failure='unqualified'")).toBe("1");
    expect(paints).toBe(beforeBoard + 1);
    media.settings.pictureLookDigest = "timeout";
    timedOut = true;
    const timeout = words("Painting unavailable. The world took too long.", "timeout");
    expect(await ask("alice")).toEqual(timeout);
    expect(await ask("bob")).toEqual(timeout);
    expect(paints).toBe(beforeBoard + 2);
    expect(
      await sql("SELECT media_failure FROM clockgrove.rerun_budgets WHERE purpose='media'"),
    ).toBe("timeout");
  });
});
