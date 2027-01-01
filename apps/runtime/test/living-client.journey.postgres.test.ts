// test-tier: 1
// test-seconds: 16
// test-claim: Two apps play a private living world to a shared win using the client and carry a player across.
// test-reason: Guest play, perceptions and keeper decisions need the local Worker and PostgreSQL.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Ajv } from "ajv";
import { expect, it } from "vitest";
import {
  type LivingAction,
  type LivingResult,
  LivingTurnError,
  LivingWorldClient,
  livingActionChecker,
  livingRefusalCodes,
  runLivingTurn,
  WorldClient,
} from "../../../packages/client/src/index.js";
import { caveFixture } from "../../../packages/simulator/test/cave-fixture.js";
import { writePack } from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { checkLivingTypes } from "./living-types.js";
import { serving } from "./wickerfold-world.js";

async function read<T>(result: Promise<LivingResult<T>>) {
  const answer = await result;
  if (!answer.ok) throw new Error(answer.reason);
  return answer.value;
}

it("wins the singing stone together through the living client", async ({ onTestFinished }) => {
  const work = await mkdtemp(join(tmpdir(), "living-client-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(work, "pack");
  await writePack(pack, await caveFixture());
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const serve = serving(fixture, worker, pack, join(work, "games"));
    await serve("provision", async (world) => {
      async function connect(name: string) {
        const client = new Client({ name, version: "1.0.0" });
        onTestFinished(() => client.close());
        await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", world.origin)));
        return client;
      }
      const app = async (name: string) => new LivingWorldClient(await connect(name));
      const guide = await readFile(
        new URL("../../../packages/client/release/README.md", import.meta.url),
        "utf8",
      );
      expect(guide.match(/^## .+$/mu)?.[0]).toBe("## Start and play a living world");
      expect(guide).not.toMatch(/private games?|start_game|resume_game|join_game/iu);
      const example = guide.split("```ts\n")[1]!.split("```")[0]!;
      const source = stripTypeScriptTypes(example);
      const { firstTurn } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
      expect(await firstTurn(await app("reader"), new WorldClient(world.origin))).toMatchObject({
        place: { id: "cave.hut" },
        outcome: { status: "committed" },
      });
      const connection = await connect("one");
      const check = await livingActionChecker(connection, new Ajv({ allErrors: true }));
      const move = { kind: "go", exit: "unseen" };
      expect(check(move)).toEqual({ ok: true, value: move });
      expect(check({ kind: "goo" })).toMatchObject({ ok: false, field: "/kind" });
      expect(check({ kind: "go" })).toMatchObject({ ok: false, field: "/exit" });
      expect(check({ ...move, exiit: "hut" })).toMatchObject({ ok: false, field: "/exiit" });
      expect(
        check({ kind: "stand", instruction: { kind: "work", type: "try", payload: {}, count: 0 } }),
      ).toMatchObject({ ok: false, field: "/instruction/count" });
      expect(check({ kind: "injure", agree: ["no"] })).toMatchObject({
        ok: false,
        field: "/agree/0",
      });
      // The singing stone is a declared game. Its order schema reports the nested error.
      expect(
        check({ kind: "game-orders", gameId: "g", round: 1, orders: [{ type: "", payload: {} }] }),
      ).toMatchObject({ ok: false, field: "/orders/0/type" });
      expect(check({ kind: "shove", characterId: "p", objectId: "rock" })).toMatchObject({
        ok: false,
        field: "/objectId",
      });
      expect(check({ kind: "shove", objectId: 0 })).toMatchObject({
        ok: false,
        field: "/objectId",
      });
      const one = new LivingWorldClient(connection);
      const two = await app("two");
      const first = await read(one.start());
      const initial = await read(one.look(first.token, { roster: true }));
      const id = first.world.worldId;
      const refused = await read(one.act(first.token, { action: { kind: "say", text: " " } }));
      expect(refused.outcome).toMatchObject({
        status: "refused",
        code: "invalid-speech",
        reason: "Speech is 1 to 512 well-formed characters, not only spaces.",
      });
      const blocked = await read(one.act(first.token, { action: { kind: "go", exit: "nowhere" } }));
      expect(blocked.outcome).toMatchObject({ status: "refused", code: "no-exit" });
      for (const { outcome } of [refused, blocked]) {
        if (outcome.status !== "refused") throw new Error("Expected a refusal");
        expect(livingRefusalCodes).toContain(outcome.code);
        expect(outcome).not.toHaveProperty("unknownCode");
      }
      expect((await read(one.list(first.token))).worlds).toMatchObject([
        { worldId: id, keeper: true },
      ]);
      const ask = await read(one.restart(first.token, id));
      if (!("confirmation" in ask)) throw new Error("Expected a restart question");
      expect(ask.question).toContain("Everyone loses all progress");
      const fresh = await read(one.restart(first.token, id, ask.confirmation));
      if (!("world" in fresh)) throw new Error("Expected a new world");
      expect(fresh.world.worldId).not.toBe(id);
      const invitation = (await read(one.invite(fresh.token))).invitation;
      await read(one.act(fresh.token, { action: { kind: "go", exit: "mouth" } }));
      const beforeEntry = await read(one.recap(fresh.token));
      expect(beforeEntry.look.place.id).toBe("cave.mouth");
      const privateIds = beforeEntry.latest.at(-1)?.eventIds;
      if (!privateIds?.length) throw new Error("Expected a perception before entry");
      expect(
        (await read(one.why(fresh.token, { eventIds: privateIds }))).events?.[0]?.eventId,
      ).toBe(privateIds[0]);
      const guest = await read(two.join({ invitation }));
      const unseen = await read(two.why(guest.token, { eventIds: privateIds }));
      expect(unseen.events).toEqual([]);
      expect(unseen.unknown).toBe(true);
      expect(unseen.unknownEventIndexes).toEqual(privateIds.map((_, index) => index));
      if (!guest.personaId) throw new Error("Expected a player");
      expect((await read(one.remove(fresh.token, guest.personaId))).removed).toBe(true);
      const give = await read(one.giveUp(fresh.token, fresh.world.worldId));
      if (!("confirmation" in give)) throw new Error("Expected a give-up question");
      expect(
        await read(one.giveUp(fresh.token, fresh.world.worldId, give.confirmation)),
      ).toMatchObject({ status: "given-up" });

      // The world acts but its answer is lost. The same turn sent again gets that first answer.
      const solo = await read(one.start({ entry: "one" }));
      let lose = true;
      const lossy = new LivingWorldClient({
        async callTool(request) {
          const answer = await connection.callTool(request);
          if (!lose || request.name !== "play_act") return answer;
          lose = false;
          throw new Error("connection lost");
        },
      });
      const walk = {
        ...{ token: solo.token, look: solo.look, words: "Go out.", key: "walk-1" },
        ...{ app: "storyteller", version: "1", tool: "walk" },
        decide: async (): Promise<LivingAction> => ({ kind: "go", exit: "mouth" }),
        answer: async () => "You are outside.",
      };
      const failure = await runLivingTurn(lossy, walk).catch((error: unknown) => error);
      if (!(failure instanceof LivingTurnError)) throw new Error("Expected a lost answer");
      expect(failure).toMatchObject({ message: "connection lost", key: "walk-1" });
      const again = await runLivingTurn(lossy, {
        ...walk,
        repeat: failure.repeat,
        decide: () => Promise.reject(new Error("decided again")),
      });
      expect(again).toMatchObject({
        reportId: failure.reportId,
        key: "walk-1",
        answer: "You are outside.",
        result: { ok: true, value: { look: { place: { id: "cave.mouth" } } } },
      });
      expect((await read(one.recap(solo.token))).acts).toMatchObject([
        { kind: "go", operands: { exit: "mouth" }, outcome: { status: "committed" } },
      ]);
      const seen = await read(one.viewState(solo.token));
      expect(seen.look?.place.id).toBe("cave.mouth");
      const way = seen.may?.act.find((choice) => choice.kind === "go" && choice.exit === "hut");
      if (!way) throw new Error("Expected the way back");
      expect((await read(one.viewAct(solo.token, { action: way }))).look?.place.id).toBe(
        "cave.hut",
      );
      const items = await read(one.viewPerceptions(solo.token, { after: 0 }));
      expect(items.next).toBeGreaterThan(0);
      // The world itself refuses a confirmation it never gave.
      const attempt = await read(one.act(solo.token, { words: "Hum loudly.", confirm: "none" }));
      expect(attempt.outcome).toMatchObject({ status: "refused", code: "invalid-input" });
      expect(await read(one.news(solo.token))).toMatchObject({ on: false, handle: null, used: 0 });
      expect(await read(one.news(solo.token, { limit: 3 }))).toMatchObject({ on: false, limit: 3 });
      const paper = await one.gazette(1);
      expect(paper).toMatchObject({ ok: false, code: "no_day_length" });
      expect(paper).not.toHaveProperty("unknownCode");
      expect(await read(one.games(solo.token))).toMatchObject({ invitations: [], over: null });

      const ada = await read(one.start());
      expect((await read(one.hint(ada.token))).hint?.text).toBe("Take another look around.");
      const act = async (app: LivingWorldClient, token: string, action: LivingAction) => {
        const reply = await read(app.act(token, { action }));
        expect(reply.outcome.status).toBe("committed");
        return reply.outcome;
      };
      const go = (exit: string): LivingAction => ({ kind: "go", exit });
      await act(one, ada.token, go("mouth"));
      const past = await read(one.recap(ada.token));
      expect(past.look.place.id).toBe("cave.mouth");
      const eventIds = past.latest.at(-1)?.eventIds;
      if (!eventIds?.length) throw new Error("Expected a perception");
      expect((await read(one.why(ada.token, { eventIds: [eventIds[0]!] }))).events).toMatchObject([
        { eventId: eventIds[0] },
      ]);
      expect((await read(one.undo(ada.token))).look?.place.id).toBe("cave.hut");
      const { pass } = await read(one.pass(ada.token));
      const back = await read(two.carryOn(pass));
      expect(back.personaId).toBe(ada.personaId);
      const spent = await one.carryOn(pass);
      expect(spent).toMatchObject({
        ok: false,
        code: "pass-refused",
        reason: "This pass can't be used.",
      });
      expect(spent).not.toHaveProperty("unknownCode");
      if (!ada.invitation) throw new Error("Expected an invitation");
      const bo = await read(one.join({ invitation: ada.invitation }));
      const a = (action: LivingAction) => act(two, back.token, action);
      const b = (action: LivingAction) => act(one, bo.token, action);
      await b(go("mouth"));
      await b(go("hut"));
      await b({ kind: "carry", act: "pickup", thingId: "cave.key" });
      expect((await read(one.leave(bo.token, { stepOut: true }))).outcome.status).toBe("committed");
      await a(go("mouth"));
      await a({ kind: "carry", act: "pickup", thingId: "cave.stone" });
      await a(go("hut"));
      await b({ kind: "say", text: "Back." });
      expect((await read(one.look(bo.token))).look.place.id).toBe("cave.hut");
      const ending = await a({ kind: "carry", act: "drop", thingId: "cave.stone" });
      expect(ending).toMatchObject({ endings: [{ result: "win", score: 1 }] });
      await checkLivingTypes(connection, initial, ending);
      const win = { result: "win", score: 1 };
      expect((await read(one.games(bo.token))).ended).toMatchObject([
        {
          ending: "home",
          players: [win, win],
          score: { name: "Treasures", yours: 1, changes: [{ worth: 1 }] },
        },
      ]);
    });
  });
});
