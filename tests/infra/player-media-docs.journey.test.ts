// test-tier: 0
// test-seconds: 1
// test-claim: The published player file example enables checks on an existing world and the guides no longer instruct owners to deploy a separate service.
import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { worldEnvironmentSchema } from "../../infra/environment-schema.ts";

it("enables player files from the published instructions", () => {
  const root = new URL("../../", import.meta.url);
  const read = (path: string) => readFileSync(new URL(path, root), "utf8");
  const guide = read("docs/runbooks/player-media.md");
  const example = guide.split("```json")[1]!.split("```")[0]!;
  const manifest = JSON.parse(read("worlds/fixture/deploy/environments/development.json"));
  expect(
    worldEnvironmentSchema("clockgrove-test-world").parse({ ...manifest, ...JSON.parse(example) })
      .playerMedia,
  ).toMatchObject({ limitMicrousd: 10000, providers: { transcribe: "deepgram/nova-3" } });
  expect(guide).toContain("PLAYER_MEDIA_OWNER");
  for (const file of readdirSync(new URL("docs/", root), { recursive: true })) {
    if (file.endsWith(".md")) expect(read("docs/" + file), file).not.toMatch(/media[ _-]?desk/i);
  }
});
