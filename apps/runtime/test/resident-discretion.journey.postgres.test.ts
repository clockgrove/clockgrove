// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 10
// test-claim: A local resident answers from private regard and remembers an agreement about the asker.
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  type FixtureSource,
  type Json,
  sha256Hex,
} from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";

const characterId = "beacon.master";
const objectId = "beacon.hammer";
async function configure({ manifest, resources }: FixtureSource, mode?: string) {
  const path = "policies/behavior.json";
  const behavior = decodeResource(resources[path]!, path) as { policy: { ownership: object } };
  behavior.policy.ownership = {
    schemaVersion: 1,
    open: ["beacon.hall"],
    belongings: [objectId, "beacon.chair"].map((id) => ({
      objectId: id,
      owner: { kind: "character", objectId: characterId },
    })),
  };
  const deeds = "policies/deeds.json";
  manifest.policies.push({ id: "beacon.deeds", path: deeds, version: 1 });
  const perception = "policies/perception.json";
  const senses = decodeResource(resources[perception]!, perception) as Json;
  if (mode === "height") senses.policy.access.push({ observerId: characterId, effect: "reduce" });
  const visitors = "policies/visitors.json";
  const policy = decodeResource(resources[visitors]!, visitors) as Json;
  if (mode)
    policy.entities.find((item: Json) => item.id === characterId).manner = { heeds: ["go"] };
  const words =
    mode === "named"
      ? {
          confidence: { seen: 4500, heard: 4500 },
          lines: { question: "Did you take my tools?", refuse: "No, I cannot trust you at sea." },
        }
      : mode
        ? {}
        : { encounters: ["warn", "forgive"] };
  for (const [file, value] of [
    [perception, senses],
    [visitors, policy],
    [path, behavior],
    [deeds, { type: "clockgrove.deed-policy", schemaVersion: 1, ...words }],
  ] as const) {
    const bytes = encodeResource(value);
    resources[file] = bytes;
    manifest.policies.find((entry: { path: string }) => entry.path === file).sha256 =
      await sha256Hex(bytes);
  }
}

it.each([true, false])(
  "answers from personal regard and keeps an earlier agreement (asked first %s)",
  async (first) => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const { submit, sql, target, route } = await visitorFixture(
        fixture,
        "sight",
        undefined,
        true,
        configure,
      );
      await submit("join");
      const ask = (key: string, revision: bigint, id = characterId) =>
        submit(
          key,
          { characterId: id, action: { kind: "quiet" } },
          revision,
          undefined,
          "visitor.ask",
        );
      expect((await ask("elsewhere", 0n, "beacon.pilot")).value).toMatchObject({
        status: "refused",
      });
      const yes = {
        status: "committed",
        answer: { characterId, outcome: "done", reason: "They agree to keep quiet about you." },
      };
      if (first) {
        const initial = await ask("first", 0n);
        expect(initial.value).toMatchObject(yes);
        expect(initial.events).toMatchObject([
          {
            type: "visitor.quiet",
            payload: { characterId },
            attribution: { personaId: "reader-persona" },
          },
        ]);
      }
      expect((await submit("take", { kind: "pickup", objectId }, 0n)).value).toMatchObject({
        status: "committed",
      });
      const after = await ask("after", 1n);
      expect(after.value).toMatchObject(
        first
          ? yes
          : {
              status: "refused",
              refusal: { code: "declined", reason: "No. I don't trust you enough to do that." },
            },
      );
      if (!first) {
        expect(after.events).toEqual([]);
        const returned = await submit(
          "return",
          {
            kind: "give",
            objectId,
            recipient: { kind: "character", objectId: characterId },
          },
          1n,
        );
        expect(returned.value).toMatchObject({ status: "committed" });
        expect((await ask("forgiven", 2n)).value).toMatchObject(yes);
      }

      await expectHistoryReplayInert({
        sql,
        scope: { ...target, ...route },
        withSqlClient: (read) => withClient(fixture.environment, read),
      });
    });
  },
);

it.each(["height", "named"])(
  "asks about a theft by %s and refuses only on sufficient distrust",
  async (mode) => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const { submit, visitors } = await visitorFixture(
        fixture,
        "sight",
        undefined,
        true,
        (source) => configure(source, mode),
      );
      const height = (value: string) =>
        Object.assign(visitors, { facts: [{ subject: "visitor", fact: "height", value }] });
      height("tall");
      await submit("join");
      const go = (key: string, revision: bigint) =>
        submit(
          key,
          { characterId, action: { kind: "go", exit: "north" } },
          revision,
          undefined,
          "visitor.ask",
        );
      const ask = async (key: string, revision: bigint, reason: string) => {
        const result = await go(key, revision);
        expect(result.value).toMatchObject({
          status: "refused",
          refusal: { code: "declined", reason },
        });
        expect(result.events).toEqual([]);
      };
      expect((await submit("take", { kind: "pickup", objectId }, 0n)).value).toMatchObject({
        status: "committed",
      });
      await ask(
        "one",
        1n,
        mode === "height" ? "Was it you who took something?" : "Did you take my tools?",
      );
      expect(
        (await submit("again", { kind: "pickup", objectId: "beacon.chair" }, 1n)).value,
      ).toMatchObject({ status: "committed" });
      await ask(
        "two",
        2n,
        mode === "height" ? "Was it you who took something?" : "No, I cannot trust you at sea.",
      );
      if (mode === "height") {
        // Same persona, different appearance. Only the height was visible.
        height("short");
        expect((await go("different", 2n)).value).toMatchObject({ status: "committed" });
      }
    });
  },
);
