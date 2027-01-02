// test-tier: 1
// test-seconds: 10
// test-claim: Standalone inventory and time questions use only the player's look, one words call and no world change.
// test-reason: Guest words cross the Worker, model accounting and PostgreSQL.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { lighthouseGameSource } from "../../../packages/simulator/test/fixtures/private-lighthouse.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
// @ts-expect-error -- repository-local JavaScript helper has no declarations.
import * as database from "../../../scripts/database/lib.mjs";
import { bundleLocalWorker, type LocalDatabaseFixture } from "../local/world.js";
import { serving } from "./wickerfold-world.js";
import { truthOf } from "./world-fixture.js";

it("answers from the player's look without spending a move or a second call", async ({
  onTestFinished,
}) => {
  const work = await mkdtemp(join(tmpdir(), "visitor-questions-"));
  onTestFinished(() => rm(work, { recursive: true, force: true }));
  const pack = join(work, "hammer");
  const source = await lighthouseGameSource("hammer");
  await writePack(
    pack,
    await editVisitorPolicy(source, (policy) => ({
      ...policy,
      spaces: policy.spaces.map((room) =>
        room.id === "beacon.gallery" ? { ...room, dark: true } : room,
      ),
    })),
  );
  const worker = bundleLocalWorker(work);
  await database.withDisposableDatabase(async (fixture: LocalDatabaseFixture) => {
    const sql = truthOf(fixture);
    const state = () =>
      sql(
        "SELECT revision, simulation_time, state_hash FROM clockgrove.partition_states ORDER BY timeline_id, partition_id, space_id",
      );
    const serve = serving(fixture, worker, pack, join(work, "games"), undefined, {
      "what do I have": { kind: "none", next: "inventory" },
      "¿Qué llevo?": { kind: "none", next: "inventory" },
      "what time is it": { kind: "none", next: "time" },
      今日は何日ですか: { kind: "none", next: "time" },
    });
    await serve("provision", async (_world, call) => {
      const { token } = (await call("play_start")).value;
      const ask = async (words: string, reason: string) => {
        const before = await state();
        expect(before).not.toBe("");
        const { value } = await call("play_act", { token, words });
        expect(value.outcome).toMatchObject({ status: "refused", code: "no-effect", reason });
        expect(await state()).toBe(before);
      };
      await ask("what do I have", "You’re carrying nothing.");
      const { value } = await call("play_act", {
        token,
        action: { kind: "carry", act: "pickup", thingId: "beacon.hammer" },
      });
      expect(value.outcome.status).toBe("committed");
      await ask("¿Qué llevo?", "You’re carrying Hammer.");
      const look = (await call("play_look", { token })).value.look;
      const light = "It is day. The light is bright.";
      expect(look.visibleFacts).toContainEqual(
        expect.objectContaining({ subject: "here", fact: "light", words: light }),
      );
      await ask("what time is it", light);
      await ask("今日は何日ですか", light);
      const moved = await call("play_act", { token, action: { kind: "go", exit: "north" } });
      expect(moved.value.look.light).toBe("dark");
      await ask("what time is it", "You can’t tell the time from here.");
      expect(
        await sql(
          "SELECT count(*) FROM clockgrove.feature_model_calls WHERE evidence->>'feature'='visitor-words'",
        ),
      ).toBe("5");
    });
  });
});
