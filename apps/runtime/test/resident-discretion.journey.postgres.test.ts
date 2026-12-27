// test-tier: 0
// test-seconds: 5
// test-claim: A local resident answers from private regard and remembers an agreement about the asker.

import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  type FixtureSource,
  sha256Hex,
} from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { visitorFixture } from "./visitor-fixture.js";
import { type DatabaseFixture, withClient } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";

const characterId = "beacon.master";
const objectId = "beacon.hammer";
async function configure({ manifest, resources }: FixtureSource) {
  const path = "policies/behavior.json";
  const behavior = decodeResource(resources[path]!, path) as { policy: { ownership: object } };
  behavior.policy.ownership = {
    schemaVersion: 1,
    open: ["beacon.hall"],
    belongings: [{ objectId, owner: { kind: "character", objectId: characterId } }],
  };
  const deeds = "policies/deeds.json";
  manifest.policies.push({ id: "beacon.deeds", path: deeds, version: 1 });
  for (const [file, value] of [
    [path, behavior],
    [deeds, { type: "clockgrove.deed-policy", schemaVersion: 1, encounters: ["warn", "forgive"] }],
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
              refusal: { code: "declined", reason: "They will not agree to keep quiet about you." },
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
