// test-tier: 0
// test-seconds: 9
// test-claim: Only a watching owner with a remembered wrong and a declared guard stops a pickup.

import { decodeResource, encodeResource, parseVisitorPolicy } from "@clockgrove/world-pack-sdk";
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
const axe = "beacon.axe-01";
const owner = "beacon.master";
const take = { kind: "pickup", objectId: hammer };
const drop = { kind: "drop", objectId: hammer };

function configure(mode: "guard" | "unseen" | "undeclared" | "carrying" | "lamplight") {
  return async ({ manifest, resources }: FixtureSource) => {
    const path = "policies/behavior.json";
    const behavior = decodeResource(resources[path]!, path) as { policy: { ownership: object } };
    behavior.policy.ownership = {
      schemaVersion: 1,
      open: ["beacon.hall"],
      belongings: (mode === "carrying" ? [hammer, axe] : [hammer]).map((objectId) => ({
        objectId,
        owner: { kind: "character", objectId: owner },
      })),
    };
    const replace = async (path: string, value: object) => {
      const bytes = encodeResource(value);
      resources[path] = bytes;
      manifest.policies.find((entry: { path: string }) => entry.path === path).sha256 =
        await sha256Hex(bytes);
    };
    await replace(path, behavior);
    if (mode === "lamplight") {
      const path = "policies/visitors.json";
      const visitors = parseVisitorPolicy(decodeResource(resources[path]!, path));
      await replace(path, {
        ...visitors,
        spaces: visitors.spaces.map((room) =>
          room.id === "beacon.hall" ? { ...room, dark: true } : room,
        ),
        entities: visitors.entities.map((item) =>
          item.id === hammer ? { ...item, light: true } : item,
        ),
      });
    }
    if (mode === "carrying") {
      const path = "policies/visitors.json";
      const visitors = parseVisitorPolicy(decodeResource(resources[path]!, path));
      const mobility = visitors.mobility!;
      await replace(path, {
        ...visitors,
        carrying: true,
        mobility: {
          ...mobility,
          archetypes: mobility.archetypes.map((kind) =>
            kind.id === "beacon.chest-kind" ? { ...kind, mobility: "world" } : kind,
          ),
        },
      });
    }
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

it("guards a loose item going into a carried chest but allows repacking a held item", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit } = await visitorFixture(
      fixture,
      "sight",
      undefined,
      true,
      configure("carrying"),
    );
    const containerId = "beacon.chest";
    const put = { kind: "placeInContainer", objectId: hammer, containerId };
    await submit("join");
    expect(
      (await submit("chest", { kind: "pickup", objectId: containerId }, 0n)).value,
    ).toMatchObject({ status: "committed" });
    expect((await submit("first", take, 1n)).value).toMatchObject({ status: "committed" });
    expect((await submit("repack", put, 2n)).value).toMatchObject({ status: "committed" });
    const loose = await submit("loose", { ...put, objectId: axe }, 3n);
    expect(loose.value).toMatchObject({ status: "refused", refusal: { code: "guarded" } });
    expect(loose.events).toEqual([]);
  });
});

it("cannot guard a remembered belonging after the light goes out", async () => {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    const { submit, identity } = await visitorFixture(
      fixture,
      "sight",
      undefined,
      true,
      configure("lamplight"),
    );
    await submit("join");
    const lamp = (kind: string) =>
      submit(kind, { action: { kind, target: hammer } }, null, identity, "visitor.sense");
    expect((await lamp("light")).value).toMatchObject({ status: "committed" });
    expect((await submit("first", take, 0n)).value).toMatchObject({ status: "committed" });
    expect((await submit("drop", drop, 1n)).value).toMatchObject({ status: "committed" });
    expect((await submit("visible", take, 2n)).value).toMatchObject({
      status: "refused",
      refusal: { code: "guarded" },
    });
    expect((await lamp("extinguish")).value).toMatchObject({ status: "committed" });
    expect((await submit("hidden", take, 2n)).events).toMatchObject([
      { type: "visitor.mobility", payload: { kind: "pickup", objectIds: [hammer] } },
    ]);
  });
});
