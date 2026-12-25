// test-tier: 0
// test-seconds: 0.2
// test-claim: A Settings read reports the installed pack's bringing rules lowered, never raised, by
//   the deployment cap, and omits them when the pack declares none

// Issue 1927: a world pack says what visitors may bring, the deployment's cap can only lower it,
// and the Settings read reports the result. A real `RuntimeWorker` reads the installed fixture
// pack's policies through the production `bringingOf`.

import { type BringingCap, decodeOpaqueId, decodeSettingsView } from "@clockgrove/contracts";
import { countListingSteps, visitorConditionsOf, visitorItemById } from "@clockgrove/kernel";
import { createSimulatorPackPorts } from "@clockgrove/simulator";
import { decodeResource, encodeResource, validateWorldPack } from "@clockgrove/world-pack-sdk";
import { expect, it, vi } from "vitest";
import {
  type FixtureSource,
  sha256Hex,
} from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import { allowedMediaOf, bringingOf, installedVisitors } from "../src/visitors.js";
import { type RuntimeOwnerBindings, RuntimeWorker } from "../src/worker.js";
import { authenticationFixture } from "./auth-fixture.js";

const SCOPE = {
  tenantId: "tenant-runtime",
  worldId: "world-runtime",
  timelineId: "timeline-runtime",
  spaceId: "space-runtime",
};
const POLICY = "policies/visitors.json";

/** The visitor fixture pack, its visitor policy declaring `bringing` unless undefined. */
async function pack(bringing?: object): Promise<FixtureSource> {
  const source = await buildVisitorWorldSource();
  const policy = decodeResource(source.resources[POLICY]!, POLICY) as Record<string, unknown>;
  const bytes = encodeResource(bringing === undefined ? policy : { ...policy, bringing });
  source.resources[POLICY] = bytes;
  source.manifest.policies.find((entry: { path: string }) => entry.path === POLICY).sha256 =
    await sha256Hex(bytes);
  return source;
}

const photograph = { becomes: "a print", needsLight: true, perVisitor: 3, worldTotal: 40 };
const recording = { becomes: "a cassette", needsPlayer: true, perVisitor: 2, worldTotal: 12 };
const full = {
  level: "full",
  search: "world",
  photograph,
  recording,
  filters: { violence: true, badLanguage: { words: ["drat"] } },
};
const words = { level: "words", photograph };
const filters = { violence: true, hate: false, badLanguage: ["drat"] };
const checks = ["sexual_minors", "personal_details", "violence", "bad_language"];
const plain = { violence: false, hate: false, badLanguage: null };

it("reports the pack's bringing rules lowered, never raised, by the deployment cap", async () => {
  const ports = createSimulatorPackPorts({ sha256: sha256Hex });
  const sources = { none: await pack(), full: await pack(full), words: await pack(words) };
  for (const source of Object.values(sources))
    expect(await validateWorldPack(source, ports)).toMatchObject({ ok: true });

  const fixture = authenticationFixture();
  fixture.setWorldGrants(
    ["runtime:no-op", "runtime:world-observe"].map((grant) => decodeOpaqueId(grant, "GrantRef")),
  );
  const policies = (source: FixtureSource) =>
    Object.entries(source.resources)
      .filter(([path]) => path.startsWith("policies/"))
      .map(([path, bytes]) => decodeResource(bytes, path));
  const getSpace = vi.fn<RuntimeOwnerBindings["getSpace"]>(() => {
    throw new Error("must not route");
  });
  const post = (source: FixtureSource, cap?: BringingCap | "invalid", extra: object = {}) =>
    new RuntimeWorker(fixture.authenticator, {
      getSpace,
      allowedMedia: async () => allowedMediaOf(policies(source)),
      bringing: async () => bringingOf(policies(source)),
      ...(cap === undefined ? {} : { bringingCap: cap }),
    }).fetch(
      new Request("http://runtime.test/v1/runtime/settings", {
        method: "POST",
        headers: { authorization: "Bearer valid", "content-type": "application/json" },
        body: JSON.stringify({ version: 1, ...SCOPE, ...extra }),
      }),
    );
  const settings = async (source: FixtureSource, cap?: BringingCap | "invalid") => {
    const response = await post(source, cap);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(decodeSettingsView(body)).toEqual(body);
    return body;
  };

  const before = await settings(sources.none);
  expect(before).not.toHaveProperty("bringing");
  expect(await settings(sources.none, { level: "off" })).toEqual(before);

  const { bringing, ...rest } = await settings(sources.full);
  expect(rest).toEqual(before);
  expect(bringing).toEqual({
    level: "full",
    search: "world",
    photograph,
    recording,
    filters,
    checks,
  });

  expect(
    (
      await settings(sources.full, {
        level: "words",
        photograph: { perVisitor: 1 },
        recording: { worldTotal: 1 },
      })
    ).bringing,
  ).toEqual({
    level: "words",
    search: "world",
    photograph: { ...photograph, perVisitor: 1 },
    recording: { ...recording, perVisitor: 1, worldTotal: 1 },
    filters,
    checks,
  });

  expect(
    (
      await settings(sources.words, {
        level: "full",
        photograph: { perVisitor: 99, worldTotal: 999 },
      })
    ).bringing,
  ).toEqual({
    level: "words",
    search: "room",
    photograph,
    filters: plain,
    checks: ["sexual_minors", "personal_details"],
  });

  const off = { level: "off", search: "world", filters, checks };
  expect((await settings(sources.full, { level: "off" })).bringing).toEqual(off);
  expect((await settings(sources.full, "invalid")).bringing).toEqual(off);

  expect((await post(sources.full, undefined, { search: "room" })).status).toBe(400);
  expect(getSpace).not.toHaveBeenCalled();
});

it("indexes the visitor policy as it is loaded, so the first act walks none of the pack", async () => {
  const policy = decodeResource((await pack()).resources[POLICY]!, POLICY) as {
    entities: { id: string }[];
  };
  const { id } = policy.entities[0]!;
  const reason = "It is stuck.";
  for (const size of [128, 12_800]) {
    const far = Array.from({ length: size }, (_, index) => ({
      ...policy.entities[0]!,
      id: `far-${index}`,
    }));
    const content = encodeResource({
      ...policy,
      entities: [...far, ...policy.entities],
      stateConditions: [...far, { id }].map((item) => ({
        entityId: item.id,
        state: "opened",
        dark: true,
        reason,
      })),
    });
    const { policy: loaded } = installedVisitors({
      contentHash: "0".repeat(64),
      resources: [{ kind: "policies", id: "visitors", version: 1, path: POLICY, content }],
    } as unknown as Parameters<typeof installedVisitors>[0]);
    const first = countListingSteps(() => [
      visitorItemById(loaded, id)?.id,
      visitorConditionsOf(loaded, id).length,
    ]);
    expect(first).toEqual({ result: [id, 1], steps: { visited: 0, lookups: 4 } });
  }
});
