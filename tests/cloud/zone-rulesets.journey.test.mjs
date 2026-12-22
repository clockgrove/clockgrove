// A world redeployed from a state that still holds its old zone rulesets keeps them, unchanged,
// through the provision and bindings stages, and only the routing stage, after its Worker carrying
// the new limits is published, deletes them; a new world gets none. OpenTofu plans each stage
// offline from a hand-written state, and plan review refuses any other deletion.

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { retainedZoneRulesetArgs, verifyPlan } from "../../scripts/ci/deployment-authority.mjs";
import { root } from "../../scripts/ci/evidence.mjs";
import { planWorldOffline } from "../../scripts/infra-plan.mjs";

const temporaries = [];
afterAll(() => Promise.all(temporaries.map((dir) => rm(dir, { recursive: true, force: true }))));

// One scratch world in one scratch zone, its environment `production`.
const zoneId = "8f2e4a6c0b1d3f5e7a9c2b4d6e8f0a1c";
const slug = "scratch-harbour";
const host = "cave.example.com";
const scope = { world: slug, environment: "production" };
const name = (suffix) => `clockgrove-${slug}--production--${suffix}`;
const queue = (base) => ({ name: name(base), deadLetter: name(`${base}-dlq`) });
const config = {
  environment: "production",
  resources: {
    worker: name("runtime"),
    queues: {
      worldReactions: queue("reactions"),
      cognitiveIndexing: queue("indexing"),
      externalEffects: queue("effects"),
    },
    buckets: { artifacts: name("artifacts"), assets: name("assets"), backups: name("backups") },
    hyperdrive: name("postgres"),
    analytics: name("metrics"),
    aiGateway: `clockgrove-${slug}_production_models`,
    serviceToken: name("operations"),
    turnstile: name("public"),
    database: {
      project: name("postgres"),
      branch: name("main"),
      database: name("world"),
      roles: {
        migrations: "clockgrove_migrator",
        runtime: "clockgrove_runtime",
        support: "clockgrove_support",
        backup: "clockgrove_backup",
        management: "clockgrove_management_reader",
        worldAuthorization: "clockgrove_world_reader",
        guestAdmission: "clockgrove_guest_admission",
      },
      region: "aws-us-west-2",
    },
  },
  authentication: {
    providerEnvironment: "production",
    trustedIssuers: [
      { kind: "oidc", issuer: "https://login.example.net", audience: "harbour-players" },
    ],
    clientOrigins: ["https://harbour.example.net"],
    safetyRules: [],
  },
  domains: { runtime: host, dnsTarget: "example.com" },
  safeIds: {
    cloudflareAccountId: "3c1d9a7e5b2f4d6c8e0a1b3d5f7c9e2a",
    cloudflareZoneId: zoneId,
  },
  retention: { queueSeconds: 86400, databaseSeconds: 21600, artifactDays: 30 },
  budgets: { modelMonthlyUsd: 50, requestsPerMinute: 60, databaseMinCu: 0.25, databaseMaxCu: 1 },
  compatibilityDate: "2026-10-01",
  personalDetails: "opt-out",
  modelAliases: { default: "interactive-standard", background: "background-standard" },
};

// A state written before the world's limits moved into its Worker: it holds only the two zone
// rulesets. The provider's ruleset schema is at version 500 (its v4-to-v5 state migration); with
// `-refresh=false`, an excluded or deleted ruleset's attributes only need to decode.
function ruleset(resource, id, phase) {
  return {
    mode: "managed",
    type: "cloudflare_ruleset",
    name: resource,
    provider: 'provider["registry.opentofu.org/cloudflare/cloudflare"]',
    instances: [
      {
        index_key: 0,
        schema_version: 500,
        attributes: {
          id,
          zone_id: zoneId,
          name: name(resource.replace("_", "-")),
          kind: "zone",
          phase,
        },
        sensitive_attributes: [],
      },
    ],
  };
}
async function stateWithRulesets() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "clockgrove-zone-rulesets-"));
  temporaries.push(dir);
  const file = path.join(dir, "world.tfstate");
  await writeFile(
    file,
    JSON.stringify({
      version: 4,
      terraform_version: "1.13.1",
      serial: 3,
      lineage: "0d6b7f1e-5a2c-4c8e-9f3a-1b2c3d4e5f60",
      outputs: {},
      resources: [
        ruleset("rate_limit", "2a4c6e8f0b1d3f5a7c9e1b3d5f7a9c0e", "http_ratelimit"),
        ruleset("waf", "4c6e8f0a2b4d6f8a0c2e4b6d8f0a2c4e", "http_request_firewall_custom"),
      ],
    }),
  );
  return file;
}

// The stage arguments as the deploy passes them (scripts/ci/deploy.mjs, `apply`): a state holding
// old zone rulesets has them excluded from every stage's plan but routing's.
const stageArgs = (stage, preserve, inventory) => [
  `-var=activation_stage=${stage}`,
  `-var=preserve_bindings=${preserve}`,
  `-var=preserve_public_activation=${preserve}`,
  ...retainedZoneRulesetArgs(inventory, stage),
];
const stages = ["provision", "bindings", "routing"];
const rulesets = ["cloudflare_ruleset.rate_limit[0]", "cloudflare_ruleset.waf[0]"];
const rulesetChanges = (plan) =>
  (plan.resource_changes ?? [])
    .filter(({ type }) => type === "cloudflare_ruleset")
    .map(({ address, change }) => ({ address, actions: change.actions }))
    .sort((a, b) => a.address.localeCompare(b.address));
const heldRulesets = (plan) =>
  (plan.prior_state?.values?.root_module?.resources ?? [])
    .map(({ address }) => address)
    .filter((address) => address.startsWith("cloudflare_ruleset."))
    .sort();

it("keeps a serving world's old zone rulesets through provision and bindings and deletes them at routing, and creates none for a new world", async () => {
  const state = await stateWithRulesets();
  const inventory = rulesets.map((address) => ({ address }));
  // A serving world: its bindings and public activation are preserved.
  const redeploy = stages.map((stage) =>
    planWorldOffline({ scope, config, vars: stageArgs(stage, true, inventory), state }),
  );
  const fresh = stages.map((stage) =>
    planWorldOffline({ scope, config, vars: stageArgs(stage, false, []) }),
  );
  const [provision, bindings, routing, ...fromNothing] = await Promise.all([...redeploy, ...fresh]);
  // Before publication the rulesets stay in the state and in force: no plan touches them.
  for (const plan of [provision, bindings]) {
    expect(heldRulesets(plan)).toEqual(rulesets);
    expect(rulesetChanges(plan)).toEqual([]);
  }
  expect(rulesetChanges(routing)).toEqual(
    rulesets.map((address) => ({ address, actions: ["delete"] })),
  );
  // Plan review passes OpenTofu's own deletions, prior rules and all.
  const deletions = {
    resource_changes: routing.resource_changes.filter(({ type }) => type === "cloudflare_ruleset"),
  };
  expect(() => verifyPlan(deletions, config, "routing", true)).not.toThrow();
  for (const plan of fromNothing) expect(rulesetChanges(plan)).toEqual([]);
}, 120_000);

it("reviews a zone ruleset deletion as allowed only at routing, and no other deletion there", () => {
  const plan = (...changes) => ({
    resource_changes: changes.map(([address, actions]) => ({ address, change: { actions } })),
  });
  const deleted = plan(
    ["cloudflare_ruleset.rate_limit[0]", ["delete"]],
    ["cloudflare_ruleset.waf[0]", ["delete"]],
    ["cloudflare_workers_route.runtime[0]", ["no-op"]],
  );
  for (const stage of ["provision", "bindings"])
    expect(() => verifyPlan(deleted, config, stage, true)).toThrow(
      "destructive infrastructure plan refused",
    );
  expect(() => verifyPlan(deleted, config, "routing", true)).not.toThrow();
  expect(() =>
    verifyPlan(
      plan(['cloudflare_queue.runtime["worldReactions"]', ["delete"]]),
      config,
      "routing",
      true,
    ),
  ).toThrow("destructive infrastructure plan refused");
  expect(() =>
    verifyPlan(plan(["cloudflare_dns_record.runtime[0]", ["delete"]]), config, "routing", true),
  ).toThrow("destructive infrastructure plan refused");
  expect(() =>
    verifyPlan(plan(["cloudflare_ruleset.waf[0]", ["delete", "create"]]), config, "routing", true),
  ).toThrow("destructive infrastructure plan refused");
  // A ruleset is deleted only while it holds only the rules this world wrote.
  const withRules = (address, expressions) => ({
    resource_changes: [
      {
        address,
        change: {
          actions: ["delete"],
          before: { rules: expressions.map((expression) => ({ expression })) },
        },
      },
    ],
  });
  const own = 'http.host eq "cave.example.com"';
  const review = (address, expressions) => () =>
    verifyPlan(withRules(address, expressions), config, "routing", true);
  expect(review("cloudflare_ruleset.rate_limit[0]", [own])).not.toThrow();
  expect(review("cloudflare_ruleset.waf[0]", [`${own} and not ssl`])).not.toThrow();
  for (const [address, expressions] of [
    ["cloudflare_ruleset.waf[0]", [`${own} and not ssl`, 'http.host eq "shop.example.com"']],
    ["cloudflare_ruleset.rate_limit[0]", ['http.host eq "fixture.example.com"']],
    ["cloudflare_ruleset.rate_limit[0]", [`${own} and not ssl`]],
  ])
    expect(review(address, expressions)).toThrow(
      `zone ruleset deletion refused: ${address} holds rules this world did not write`,
    );
  // A Free zone's old rule counted the runtime API by path; the engine's own is deleted, recognised
  // by its whole shape as the ruleset's only rule, and a rule only like it, or beside any other, is
  // refused.
  const freeRule = {
    action: "block",
    expression: 'http.request.uri.path wildcard "/v1/*"',
    enabled: true,
    ratelimit: {
      characteristics: ["cf.colo.id", "ip.src"],
      period: 10,
      requests_per_period: 20,
      mitigation_timeout: 10,
    },
  };
  const reviewRules = (address, rules) => () =>
    verifyPlan(
      {
        resource_changes: [{ address, change: { actions: ["delete"], before: { rules } } }],
      },
      config,
      "routing",
      true,
    );
  expect(reviewRules("cloudflare_ruleset.rate_limit[0]", [freeRule])).not.toThrow();
  for (const [address, rules] of [
    ["cloudflare_ruleset.rate_limit[0]", [{ ...freeRule, action: "managed_challenge" }]],
    [
      "cloudflare_ruleset.rate_limit[0]",
      [{ ...freeRule, expression: 'http.request.uri.path wildcard "/*"' }],
    ],
    [
      "cloudflare_ruleset.rate_limit[0]",
      [{ ...freeRule, ratelimit: { ...freeRule.ratelimit, period: 60 } }],
    ],
    [
      "cloudflare_ruleset.rate_limit[0]",
      [freeRule, { expression: 'http.host eq "shop.example.com"' }],
    ],
    [
      "cloudflare_ruleset.rate_limit[0]",
      [freeRule, { ...freeRule, ratelimit: { ...freeRule.ratelimit, requests_per_period: 5 } }],
    ],
    [
      "cloudflare_ruleset.rate_limit[0]",
      [freeRule, { expression: `http.host eq "${config.domains.runtime}"` }],
    ],
    ["cloudflare_ruleset.waf[0]", [freeRule]],
  ])
    expect(reviewRules(address, rules)).toThrow(
      `zone ruleset deletion refused: ${address} holds rules this world did not write`,
    );
});

// runDeployment exposes no phase list to inject, so this reads the order of its stage calls in
// the source: the Worker carrying the limits is published after bindings and before routing.
it("publishes the Worker before the routing stage that deletes the old rulesets", async () => {
  const source = await readFile(path.join(root, "scripts/ci/deploy.mjs"), "utf8");
  const body = source.slice(source.indexOf("export async function runDeployment("));
  const at = (call) => {
    const index = body.indexOf(call);
    expect(index, call).toBeGreaterThan(-1);
    expect(body.indexOf(call, index + 1), `${call} once`).toBe(-1);
    return index;
  };
  const provision = at('await apply("provision"');
  const bindings = at('await apply("bindings")');
  const publish = at("await publishWorker(");
  const routing = at('await apply("routing")');
  expect(provision).toBeLessThan(bindings);
  expect(bindings).toBeLessThan(publish);
  expect(publish).toBeLessThan(routing);
});
