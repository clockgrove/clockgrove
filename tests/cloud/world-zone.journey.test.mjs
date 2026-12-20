// Two world repositories in one zone, each planned by the real `world:deploy --plan` CLI, own only
// their own host's DNS record and Worker route there, and plan no zone ruleset.

import { afterAll, expect, it } from "vitest";
import * as scratch from "./scratch-worlds.mjs";

afterAll(scratch.removeScratchWorlds);

it("plans two world repositories in one zone, each owning only its own host's record and route", async () => {
  const worlds = [scratch.harbour, scratch.cove];
  // Both plan at once: each candidate build waits for the other's fixed bundle directory.
  const results = await Promise.all(
    worlds.map(async (world) =>
      scratch.planDeploy(
        "--world",
        await scratch.scratchWorld(scratch.head, scratch.scratchManifest, world),
        "--environment",
        "production",
      ),
    ),
  );
  const [harbourReport, coveReport] = results.map((result, index) =>
    scratch.expectPlanned(result, {
      world: { id: worlds[index].id, packVersion: "0.4.0" },
      environment: "production",
      servedAt: `https://${worlds[index].host}`,
    }),
  );
  expect(harbourReport.zone).toEqual({
    id: scratch.zoneId,
    resources: [
      { address: "cloudflare_dns_record.runtime[0]", name: "cave.example.com" },
      { address: "cloudflare_workers_route.runtime[0]", name: "cave.example.com/*" },
    ],
  });
  expect(coveReport.zone).toEqual({
    id: scratch.zoneId,
    resources: [
      { address: "cloudflare_dns_record.runtime[0]", name: "fixture.example.com" },
      { address: "cloudflare_workers_route.runtime[0]", name: "fixture.example.com/*" },
    ],
  });
  for (const report of [harbourReport, coveReport])
    expect(
      report.plan.pending.filter(({ address }) => address.startsWith("cloudflare_ruleset.")),
    ).toEqual([]);
}, 600_000);
