// test-tier: 1
// test-seconds: 14
// test-claim: A player can reread exact private replies and the owner sees all rulings. Undo, replay and restart spend nothing twice.
// test-reason: Recovery, ownership and durable reservations require the Worker and PostgreSQL.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { adminSql } from "./admin-sql.js";
import { poster, startWorld } from "./guest-shared-world.js";
import { serving } from "./wickerfold-world.js";

it("keeps player replies and reuses rulings across undo, replay and restart", async ({
  onTestFinished,
}) => {
  const work = await mkdtemp(join(tmpdir(), "hint-records-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const worker = bundleLocalWorker(work);
  const nudge = "Look carefully.",
    pointer = "Look down.",
    answer = "Open the hidden hatch.";
  const safe = { kind: "act", act: {}, answers: { first: "no" } } as const;
  const unsafe = { kind: "act", act: {}, answers: { first: "yes" } } as const;
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const { world, call, close, state } = await startWorld(work, worker, true, undefined, {
      database: { fixture, mode: "provision" },
      time: "play",
      refereeScript: {
        [nudge]: [
          { refused: "referee-budget" },
          { refused: "referee-unavailable", afterDispatch: true },
          safe,
          unsafe,
        ],
        [pointer]: [safe, unsafe],
        [answer]: [unsafe, safe],
      },
      policy: {
        games: [
          {
            id: "help",
            name: "Help",
            about: "Look around.",
            players: { min: 1, max: 2 },
            start: { on: "players" },
            endings: [
              {
                id: "late",
                name: "Late",
                how: "Five minutes pass.",
                says: "Time is up.",
                when: { is: "elapsed", ms: 300000 },
                result: "neither",
              },
            ],
            hints: [{ nudge, pointer, answer }],
            hintFallback: "Try again.",
            hintCosts: { pointer: 2 },
            allowNegativeHintScore: true,
          },
        ],
      },
    });
    const spent = async () =>
      Number(
        await adminSql(
          fixture.environment,
          "SELECT spent_microusd FROM clockgrove.referee_budgets",
        ),
      );
    let saved: string;
    let total: number;
    try {
      const ask = async (token: string, fields: object) =>
        (await call("play_hint", { token, ...fields })).value;
      const begin = async (token: string) => {
        const result = await call("play_act", {
          token,
          action: { kind: "game-start", game: "help" },
        });
        expect(result.value.outcome, result.text).toMatchObject({ status: "committed" });
      };
      const first = (await call("play_start", { time: "play" })).value;
      const { token } = first;
      await begin(token);
      expect((await ask(token, { level: "nudge" })).hint.text).toBe("Try again.");
      expect(await spent()).toBe(0);
      expect((await ask(token, { level: "nudge" })).hint.text).toBe("Try again.");
      expect((await ask(token, { level: "nudge" })).hint.text).toBe(nudge);
      const quote = (await ask(token, { level: "pointer" })).hint;
      expect(quote.cost).toBe(2);
      expect((await call("play_act", { token, action: quote.action })).value.outcome.status).toBe(
        "committed",
      );
      expect((await ask(token, { level: "answer" })).hint.text).toBe("Try again.");
      total = await spent();
      expect(total).toBeGreaterThan(0);
      expect((await call("play_undo", { token, key: "back" })).value.outcome.status).toBe(
        "committed",
      );
      expect((await ask(token, { level: "pointer" })).hint.text).toBe(pointer);
      const journal = async (body: object) =>
        (await (
          await poster(world.origin)(
            "/v1/runtime/journal",
            { schemaVersion: 1, ...first.world, ...body },
            world.owner.credential,
          )
        ).json()) as Record<string, unknown>;
      expect(await journal({ replayTo: (await journal({})).journalHead })).toMatchObject({
        replay: { status: "replayed", matchesLive: true },
      });
      expect((await ask(token, { level: "answer" })).hint.text).toBe("Try again.");
      const records = (await ask(token, { history: true })).history;
      expect(JSON.stringify(records)).not.toMatch(/"ruling"|"modelStatus"/u);
      const owned = async (scope: object) =>
        (
          (await (
            await poster(world.origin)(
              "/v1/runtime/visitors/hint-history",
              { version: 1, ...scope },
              world.owner.credential,
            )
          ).json()) as { history: Record<string, unknown>[] }
        ).history;
      const rulings = await owned(first.world);
      expect(rulings.map(({ ruling: _, modelStatus: __, ...told }) => told)).toEqual(records);
      const held = {
        level: "answer",
        text: "Try again.",
        cost: 0,
        outcome: "withheld",
        ruling: "spoiler",
        modelStatus: "invalid",
      };
      expect(rulings).toMatchObject([
        held,
        {
          level: "pointer",
          text: pointer,
          cost: 2,
          outcome: "given",
          ruling: "cleared",
          modelStatus: "picked",
        },
        held,
        {
          level: "pointer",
          text: "This hint costs 2 points. Take it?",
          cost: 2,
          outcome: "quoted",
          ruling: "cleared",
        },
        { level: "nudge", text: nudge, cost: 0, outcome: "given", ruling: "cleared" },
        {
          level: "nudge",
          text: "Try again.",
          cost: 0,
          outcome: "withheld",
          ruling: "failed",
          modelStatus: "unavailable",
        },
        {
          level: "nudge",
          text: "Try again.",
          cost: 0,
          outcome: "withheld",
          ruling: "referee-budget",
          modelStatus: "budget",
        },
      ]);
      expect(JSON.stringify(records)).not.toContain(answer);
      expect(await spent()).toBe(total);
      const restart = { token, operation: "restart", privateWorldId: first.world.worldId };
      const confirmation = (await call("play_start", restart)).value.confirmation;
      const fresh = (await call("play_start", { ...restart, confirmation })).value;
      expect(fresh.world.worldId).not.toBe(first.world.worldId);
      saved = fresh.token;
      await begin(saved);
      expect((await ask(saved, { level: "nudge" })).hint.text).toBe(nudge);
      expect(await spent()).toBe(total);
      const friend = (await call("play_join", { invitation: fresh.invitation })).value;
      expect(await ask(friend.token, { history: true })).toMatchObject({
        private: true,
        history: [],
      });
      const refused = await ask(friend.token, { level: "pointer" });
      expect(refused.outcome.code).toBe("not-playing");
      const own = (await ask(friend.token, { history: true })).history;
      expect(own).toMatchObject([
        {
          personaId: friend.personaId,
          text: refused.outcome.reason,
          level: "pointer",
          cost: 0,
          outcome: "refused",
        },
      ]);
      const all = (await ask(saved, { history: true })).history;
      const everyone = await owned(fresh.world);
      expect(everyone.map(({ ruling: _, modelStatus: __, ...told }) => told)).toEqual(all);
      expect(all).toMatchObject([own[0], { text: nudge }]);
      expect(everyone).toMatchObject([
        { ruling: "not-playing", modelStatus: "not-asked" },
        { text: nudge, modelStatus: "picked" },
      ]);
      expect((await ask(saved, { history: true, before: own[0].position })).history).toMatchObject([
        { text: nudge },
      ]);
    } finally {
      await close();
    }
    await serving(fixture, worker, join(work, "lighthouse"), state, undefined, { [nudge]: unsafe })(
      "resume",
      async (_, again) => {
        expect((await again("play_hint", { token: saved, level: "nudge" })).value.hint.text).toBe(
          nudge,
        );
        expect(await spent()).toBe(total);
      },
    );
  });
});
