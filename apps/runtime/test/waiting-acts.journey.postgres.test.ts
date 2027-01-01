// test-tier: 1
// test-seconds: 16
// test-claim: In a town whose clock runs, a guest's act that waits for their earlier one is answered at
//  once, outlives a restart, and is done once, in order, and told of in their look; one that no longer
//  makes sense at its start is refused there and changes nothing. Owner reports survive queue pruning.
// test-reason: A waiting act is a promise the guest's client, the place's owner and the database share.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type BrowserScope, decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { expect, it } from "vitest";
import {
  decodeVisitorCommandResult,
  decodeWorldLook,
  type VisitorAction,
  visitorRequest,
} from "../../../packages/client/src/index.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import {
  bundleLocalWorker,
  type LocalDatabaseFixture,
  type LocalWorldReady,
} from "../local/world.js";
import { guestScope, poster } from "./guest-shared-world.js";
import { type Call, controlClock, STILE, serving, wickerfold } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

const TURN = 300_000;

it("answers an act that waits at once, and does it once at its turn", async ({
  onTestFinished,
}) => {
  const directory = await mkdtemp(path.join(tmpdir(), "waiting-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(
      fixture,
      bundleLocalWorker(directory),
      wickerfold,
      path.join(directory, "g"),
    );
    const sql = truthOf(fixture);
    const done = () =>
      sql(`SELECT coalesce(string_agg(payload#>>'{fact,action}', ' ' ORDER BY partition_sequence), '')
        FROM clockgrove.events WHERE event_type='visitor.commons'`);
    let token = "";
    const plot = async (call: Call, kind: string, args: object = {}) =>
      (await call("action", { token, kind, plotId: STILE, ...args })).value.outcome;

    const send = async (world: LocalWorldReady, body: unknown) => {
      const answer = await poster(world.origin)("/v1/runtime/commands", body, token);
      return decodeVisitorCommandResult(await answer.json(), undefined, answer.status);
    };

    const asked = await serve("provision", async (world, call) => {
      token = (await call("play_join")).value.token;
      const scope = await guestScope(world.origin, token);
      expect((await controlClock(world, scope, "ResumeWorld")).status).toBe(200);
      const claimed = await plot(call, "plot-claim");
      expect(claimed.status).toBe("committed");

      // The claim takes a minute of the town's time, as long as the client's default limit.
      const sent = Date.now();
      const contextOf = async () => {
        const read = poster(world.origin);
        const at = { version: 1, ...scope };
        return (await read("/v1/runtime/visitors/state", { ...at, remember: false }, token))
          .json()
          .then((state) => (state as { command: any }).command);
      };
      const water = { kind: "commons", action: { kind: "plot-water", plotId: STILE, quantity: 1 } };
      // It names the revision it was chosen on, which the town's growth changes before its turn. While
      // the clock is stopped nothing does, and nobody can say how soon the turn comes.
      expect((await controlClock(world, scope, "PauseWorld")).status).toBe(200);
      const context = await contextOf();
      const { commandId, body: chosen } = visitorRequest(
        scope as unknown as BrowserScope,
        context,
        water as unknown as VisitorAction,
      );
      const command = {
        ...(decodeCanonicalNode(chosen.command) as Record<string, unknown>),
        expected: { partitionRevision: BigInt(context.partitionRevision) },
      };
      const body = { ...chosen, command: encodeCanonicalNode(command) };
      expect(await send(world, body)).not.toHaveProperty("startsInMs");
      expect((await controlClock(world, scope, "ResumeWorld")).status).toBe(200);
      const first = await send(world, body);
      const second = await plot(call, "plot-release");
      const third = await plot(call, "plot-fill", { sourceObjectId: "wick.well" });
      expect(Date.now() - sent).toBeLessThan(20_000);
      const doing = { act: "plot-claim", until: claimed.nextFreeAt };
      expect(first).toEqual({
        ...{ status: "waiting", commandId, act: "plot-water", doing, ahead: 0 },
        startsAt: claimed.nextFreeAt,
        startsInMs: expect.any(Number),
      });
      expect(second).toMatchObject({
        ...{ status: "waiting", act: "plot-release", doing, ahead: 1 },
        startsAt: String(BigInt(claimed.nextFreeAt) + BigInt(TURN)),
        text: expect.stringMatching(/still busy .*plot claim.* start in about \d+ seconds/u),
      });
      // Letting the bed go takes no time.
      expect(third).toMatchObject({ act: "plot-fill", ahead: 2, startsAt: second.startsAt });
      const lost = await plot(call, "plot-water", { quantity: 1 });
      const taken = await plot(call, "plot-water", { quantity: 1 });
      expect([lost, taken]).toMatchObject([
        { status: "waiting", ahead: 3 },
        { status: "waiting", ahead: 4 },
      ]);
      // The same command again is the same act, in the same place.
      expect(await send(world, body)).toMatchObject({ commandId, ahead: 0 });
      const said = (await call("say", { token, text: "Lovely day." })).value;
      expect(said.outcome.status).toBe("committed");
      // Its id is its own until it is done: nothing else is said or done under it.
      const reused = async (body: { command: unknown }, change: object) => {
        const command = decodeCanonicalNode(body.command) as object;
        const other = { ...body, command: encodeCanonicalNode({ ...command, ...change }) };
        const answer = await poster(world.origin)("/v1/runtime/commands", other, token);
        const { error } = (await answer.json()) as { error?: string };
        return [answer.status, error];
      };
      const speech = { type: "visitor.say", payload: { schemaVersion: 1, text: "Mine now." } };
      expect(await reused(body, speech)).toEqual([409, "command_id_reused"]);
      // Nor does an act wait under the id of words already said.
      const spoken = visitorRequest(scope as unknown as BrowserScope, await contextOf(), {
        kind: "say",
        text: "Good morning.",
      });
      expect(await send(world, spoken.body)).toMatchObject({ status: "committed" });
      // Another place, or the same place of another world, takes an id that waits here: its receipt
      // never says what came of the act.
      for (const change of [
        `'command_id', '${lost.id}', 'routed_space_id', 'wick.elsewhere'`,
        `'command_id', '${taken.id}', 'target_address',
           target_address || jsonb_build_object('worldId', 'another')`,
      ])
        await sql(`SET session_replication_role = replica; INSERT INTO clockgrove.command_receipts
          SELECT (jsonb_populate_record(receipt, jsonb_build_object(${change}))).*
            FROM clockgrove.command_receipts AS receipt
           WHERE command_id = '${spoken.commandId}'`);
      const { type, payload } = command as Record<string, unknown>;
      expect(await reused(spoken.body, { type, payload })).toEqual([409, "command_id_reused"]);
      const { acts: listed } = (await call("wait", { token })).value.look;
      expect(listed).toMatchObject([
        { id: commandId, act: "plot-water", status: "waiting", startsAt: claimed.nextFreeAt },
        { id: second.id, act: "plot-release", status: "waiting", startsAt: second.startsAt },
        { id: third.id, act: "plot-fill", status: "waiting", startsAt: third.startsAt },
        { id: lost.id, act: "plot-water", status: "waiting" },
        { id: taken.id, act: "plot-water", status: "waiting" },
      ]);
      const gone = await plot(call, "plot-water", { quantity: 1 });
      const unreadable = await plot(call, "plot-water", { quantity: 1 });
      const back = (await call("play_join", { token })).value;
      expect(back).toMatchObject({
        token,
        outcome: { status: "waiting", act: "join", doing, ahead: 7 },
      });
      expect(back.outcome.text).toMatch(/still busy .*plot claim/u);
      expect(await done()).toBe("plot-claim");
      return { body, commandId, third, gone, unreadable, lost: [lost.id, taken.id], scope };
    });

    const report = async (world: LocalWorldReady, commandId: string) => {
      const response = await poster(world.origin)(
        "/v1/runtime/guests/model-reports",
        {
          scope: asked.scope,
          operation: "play_act",
          act: "plot-water",
          status: "waiting",
          commandId,
          report: {
            reportId: crypto.randomUUID(),
            tool: "water",
            app: "reader",
            version: "1",
            modelCalls: [],
          },
        },
        token,
      );
      expect(response.status).toBe(200);
    };
    // The place is moved while they wait, so the epochs they were sent under are stale.
    await sql("UPDATE clockgrove.timeline_partitions SET routing_epoch = routing_epoch + 1");

    // The queue survives even when a request names a vanished place or loses its trusted context.
    await sql(`UPDATE clockgrove.waiting_acts
      SET request = replace(request::text, to_json(space_id)::text, '"wick.gone"')::jsonb
      WHERE command_id = '${asked.gone.id}'`);
    await sql(`UPDATE clockgrove.waiting_acts SET request = '${JSON.stringify(encodeCanonicalNode({}))}'
      WHERE command_id = '${asked.unreadable.id}'`);

    // Nobody asks again: the place's next owner finds the acts and gives them their turns.
    await serve("resume", async (world, call) => {
      const pass = async (spanMs: number) => {
        const { pathname } = new URL(world.clock.advance);
        const body = { ...asked.scope, spanMs };
        const passed = await poster(world.origin)(pathname, body, world.owner.credential);
        expect(await passed.json()).toMatchObject({ complete: true });
      };
      const acts = async () => (await call("wait", { token })).value.look.acts;
      await report(world, asked.commandId);
      await report(world, asked.gone.id);
      const reports = async () => {
        const response = await poster(world.origin)(
          "/v1/runtime/model-calls/search",
          { version: 1, ...asked.scope, clientReports: {} },
          world.owner.credential,
        );
        return ((await response.json()) as { clientReports: { reports: unknown[] } }).clientReports
          .reports;
      };
      expect(await reports()).toMatchObject([{ outcome: "waiting" }, { outcome: "waiting" }]);
      await pass(60_000);
      await expect.poll(done, { timeout: 30_000 }).toBe("plot-claim plot-water");
      expect((await acts())[1].status).toBe("waiting");
      await pass(TURN);
      await expect
        .poll(async () => (await acts())[7].status, { timeout: 30_000 })
        .not.toBe("waiting");
      const turnedOut = await acts();
      expect(turnedOut).toEqual([
        expect.objectContaining({ id: asked.commandId, status: "committed" }),
        expect.objectContaining({ act: "plot-release", status: "committed" }),
        // Its bed was let go by the time it could start.
        {
          id: asked.third.id,
          act: "plot-fill",
          status: "refused",
          code: expect.any(String),
          reason: expect.stringMatching(/\w/u),
        },
        ...asked.lost.map((id) =>
          expect.objectContaining({ id, status: "refused", code: "world_command_failed" }),
        ),
        expect.objectContaining({ id: asked.gone.id, status: "refused", code: "space_not_found" }),
        expect.objectContaining({
          id: asked.unreadable.id,
          status: "refused",
          code: "world_command_failed",
        }),
        expect.objectContaining({ act: "join", status: "committed" }),
      ]);
      // A client of the world's own API reads the same.
      const looked = await poster(world.origin)(
        "/v1/runtime/visitors/state",
        { version: 1, ...asked.scope },
        token,
      );
      const { acts: read = [] } = decodeWorldLook(await looked.json());
      expect(read[2]).toMatchObject({ status: "refused", reason: turnedOut[2].reason });
      expect(read[0]).toMatchObject({
        status: "committed",
        value: { visitorSpaceId: turnedOut[0].placeId, nextFreeAt: expect.any(String) },
      });
      expect(await send(world, asked.body)).toMatchObject({ status: "committed" });
      expect(await done()).toBe("plot-claim plot-water plot-release");
      await report(world, asked.unreadable.id);
      await sql("DELETE FROM clockgrove.waiting_acts WHERE settled_at IS NOT NULL");
      expect(await reports()).toMatchObject([
        { outcome: "refused", code: "world_command_failed" },
        { outcome: "refused", code: "space_not_found" },
        { commandId: asked.commandId, outcome: "done", code: null },
      ]);
    });
  });
}, 180_000);
