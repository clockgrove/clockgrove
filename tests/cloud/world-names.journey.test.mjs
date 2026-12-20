// Two worlds in one zone, planned offline: each owns exactly its own Cloudflare names, no ruleset.

import { expect, it } from "vitest";
import { planWorldOffline } from "../../scripts/infra-plan.mjs";
import * as scratch from "./scratch-worlds.mjs";

it("plans two worlds in one zone with no zone ruleset and no Cloudflare name in common", async () => {
  const plans = await Promise.all(
    [scratch.harbour, scratch.cove].map((world) =>
      planWorldOffline({
        scope: { world: world.slug, environment: "production" },
        config: scratch.production(world),
      }),
    ),
  );
  const [harbourNames, coveNames] = plans.map(scratch.cloudflareNames);
  expect(harbourNames).toEqual(scratch.expectedNames(scratch.harbour));
  expect(coveNames).toEqual(scratch.expectedNames(scratch.cove));
  const shared = Object.values(harbourNames).filter((name) =>
    Object.values(coveNames).includes(name),
  );
  expect(shared).toEqual([]);
}, 120_000);
