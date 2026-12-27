// test-tier: 0
// test-seconds: 2
// test-claim: Only a present owner with a remembered wrong and a declared guard stops a pickup.

import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import {
  type FixtureSource,
  sha256Hex,
} from "../../../packages/simulator/test/fixtures/lamp-hall.js";
// @ts-expect-error -- repository-local JavaScript helper has no declaration file.
import { withDisposableDatabase } from "../../../scripts/database/lib.mjs";
import { visitorFixture } from "./visitor-fixture.js";
import type { DatabaseFixture } from "./world-fixture.js";

const hammer = "beacon.hammer";
const owner = "beacon.master";
const take = { kind: "pickup", objectId: hammer };
const drop = { kind: "drop", objectId: hammer };

function configure(mode: "guard" | "unseen" | "undeclared") {
  return async ({ manifest, resources }: FixtureSource) => {
    const path = "policies/behavior.json";
    const behavior = decodeResource(resources[path]!, path) as { policy: { ownership: object } };
    behavior.policy.ownership = {
      schemaVersion: 1,
      open: ["beacon.hall"],
      belongings: [{ objectId: hammer, owner: { kind: "character", objectId: owner } }],
    };
    const replace = async (path: string, value: object) => {
      const bytes = encodeResource(value);
      resources[path] = bytes;
      manifest.policies.find((entry: { path: string }) => entry.path === path).sha256 =
        await sha256Hex(bytes);
    };
    await replace(path, behavior);
    if (mode === "undeclared") return;
    if (mode === "unseen") {
      const senses = "policies/perception.json";
      const policy = decodeResource(resources[senses]!, senses) as { policy: object };
      await replace(senses, {
        ...policy,
        policy: { ...policy.policy, access: [{ observerId: owner, effect: "deny" }] },
      });
    }
    const deeds = "policies/deeds.json";
    manifest.policies.push({ id: "beacon.deeds", path: deeds, version: 1 });
    await replace(deeds, {
      type: "clockgrove.deed-policy",
      schemaVersion: 1,
      encounters: ["guard"],
    });
  };
}

it.each(["guard", "unseen", "undeclared"] as const)(
  "leaves %s play unchanged unless the owner knows to guard",
  async (mode) => {
    await withDisposableDatabase(async (fixture: DatabaseFixture) => {
      const { submit, sql } = await visitorFixture(
        fixture,
        "sight",
        undefined,
        true,
        configure(mode),
      );
      await submit("join");
      const first = await submit("first", take, 0n);
      expect(first.value).toMatchObject({ status: "committed", eventCount: 1 });
      expect(
        await sql(
          `SELECT string_agg(actor_id,',') FROM clockgrove.actor_beliefs WHERE payload->'proposition'->>'relation'='took'`,
        ),
      ).toBe(mode === "unseen" ? "" : owner);
      expect((await submit("drop", drop, 1n)).value).toMatchObject({ status: "committed" });
      const again = await submit("again", take, 2n);
      if (mode === "guard") {
        expect(again.events).toEqual([]);
        expect(again.value).toEqual({
          status: "refused",
          refusal: {
            code: "guarded",
            reason: "The owner is here and guarding their belongings.",
            path: "payload",
          },
        });
      } else {
        expect(again.value).toMatchObject({ status: "committed", eventCount: 1 });
        expect(again.events).toMatchObject([
          { type: "visitor.mobility", payload: { kind: "pickup", objectIds: [hammer] } },
        ]);
      }
    });
  },
);
