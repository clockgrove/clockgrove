// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 3.6
// test-claim: A made-up corpus of cards, IBANs, keys, API keys, near misses and ordinary speech
//   said in a private world is caught, missed or wrongly refused exactly as hand-labelled
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { visitorRequest } from "../../../packages/client/src/index.js";
import { guestScope, guestWorlds, poster } from "./guest-shared-world.js";

/** Made-up examples, never real personal data; key- and armour-shaped texts are joined from parts. */
interface Example {
  readonly name: string;
  readonly parts: readonly string[];
  readonly sensitive: boolean;
  readonly category?: string;
  readonly expect: "refused" | "accepted";
}

const examples: Example[] = JSON.parse(
  await readFile(new URL("./fixtures/sensitive-text-examples.json", import.meta.url), "utf8"),
);

it("reports which made-up sensitive and ordinary lines a private world's say catches, misses or wrongly refuses", {
  timeout: 120_000,
}, async ({ onTestFinished }) => {
  const start = await guestWorlds(onTestFinished);
  const { world, call } = await start("examples", true);
  const { token, world: own } = (await call("play_start")).value;
  const scope = await guestScope(world.origin, token);
  expect(scope.worldId).toBe(own.worldId);
  expect(scope.worldId).not.toBe(world.scope.worldId);
  const post = poster(world.origin);
  const say = async (text: string) => {
    const context = await post(
      "/v1/runtime/visitors/state",
      { remember: false, version: 1, ...scope },
      token,
    );
    const command = visitorRequest(
      scope as never,
      ((await context.json()) as { command: unknown }).command,
      { kind: "say", text },
    );
    const response = await post("/v1/runtime/commands", command.body, token);
    const body = (await response.json()) as { error?: string; category?: string };
    if (response.status === 422 && body.error === "sensitive-text")
      return { outcome: "refused" as const, category: body.category };
    expect(response.status, JSON.stringify(body)).toBe(200);
    return { outcome: "accepted" as const };
  };

  const report = { caught: [] as string[], missed: [] as string[], wronglyRefused: [] as string[] };
  const results: { name: string; outcome: string; category?: string | undefined }[] = [];
  for (const example of examples) {
    const result = await say(example.parts.join(""));
    results.push({ name: example.name, ...result });
    if (example.sensitive && result.outcome === "refused") report.caught.push(example.name);
    if (example.sensitive && result.outcome === "accepted") report.missed.push(example.name);
    if (!example.sensitive && result.outcome === "refused")
      report.wronglyRefused.push(example.name);
  }
  console.log(
    [
      `Sensitive text examples: ${examples.length}`,
      ...Object.entries(report).map(
        ([kind, names]) =>
          `${kind} (${names.length}):\n${names.map((name) => `  - ${name}`).join("\n")}`,
      ),
    ].join("\n"),
  );

  expect(results).toEqual(
    examples.map(({ name, expect: outcome, category }) => ({
      name,
      outcome,
      ...(outcome === "refused" && { category }),
    })),
  );
  expect({
    caught: report.caught.length,
    missed: report.missed.length,
    wronglyRefused: report.wronglyRefused.length,
  }).toEqual({ caught: 39, missed: 5, wronglyRefused: 2 });
});
