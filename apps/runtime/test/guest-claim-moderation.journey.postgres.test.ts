// test-tier: 1
// test-seconds: 14
// test-claim: A guest keeps moderation decisions after signing in, with the steps and consequences explained on both tool lists.
// test-reason: Owner moderation, private play and discovery run through the same Worker and database.
import { decodeOpaqueId, decodePrivacyCeiling, PRIVACY_CATEGORIES } from "@clockgrove/contracts";
import { PostgreSqlVisitorModeration } from "@clockgrove/persistence";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, onTestFinished } from "vitest";
import { member } from "./account-tools.js";
import { eventClient, guestWorlds, poster } from "./guest-shared-world.js";
import { testPlayerCaller } from "./trusted-context.js";

it("keeps the reading society's mute and removal decisions", async () => {
  const start = await guestWorlds(onTestFinished);
  const { world, call, client, fixture } = await start("society", true, undefined, {
    policy: { opening: "Readers meet here to discuss the book of the week." },
  });
  const { client: reader } = eventClient("reader");
  onTestFinished(() => reader.close());
  await reader.connect(
    new StreamableHTTPClientTransport(new URL(`${world.origin}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${world.player.credential}` } },
    }),
  );
  const account = await member(world.origin, world.player.credential);
  const owner = {
    tenantId: decodeOpaqueId(world.scope.tenantId, "TenantId"),
    principalId: decodeOpaqueId(world.owner.principalId, "PrincipalId"),
    privacyCeiling: decodePrivacyCeiling({
      version: 1,
      allowedCategories: [...PRIVACY_CATEGORIES],
    }),
    ...testPlayerCaller,
  } as const;
  const moderation = new PostgreSqlVisitorModeration(fixture!.runtime);
  const worldId = world.scope.worldId;
  await moderation.configure(owner, worldId, ["spoiler"]);
  const { token, personaId } = (await call("play_join", { name: "Ash" })).value;
  const action = { kind: "say", text: "Spoiler ahead." };
  expect((await call("play_act", { token, action })).value.outcome.status).toBe("committed");
  const [line] = await moderation.queue(owner, worldId);
  await moderation.act(owner, worldId, line!.id, "mute");
  const remove = async (personId: string) =>
    expect(
      (
        await poster(world.origin)(
          "/v1/runtime/private-worlds/remove",
          { version: 1, ...world.scope, personId },
          world.owner.credential,
        )
      ).status,
    ).toBe(200);
  const removed = (await call("play_join")).value;
  const removedPass = (await call("make_pass", { token: removed.token })).value.pass;
  await remove(removed.personaId);
  expect(await account("use_pass", { pass: removedPass })).toMatchObject({ error: "pass-refused" });
  const privateGame = (await call("play_start", { token, name: "Elm" })).value;
  const privatePass = (await call("make_pass", { token: privateGame.token })).value.pass;
  expect(await account("use_pass", { pass: privatePass })).toMatchObject({ error: "private-pass" });
  const { pass } = (await call("make_pass", { token })).value;
  const signed = await account("use_pass", { pass });
  expect(signed.personaId).toBe(personaId);
  expect(await account("play_act", { token: signed.token, action })).toMatchObject({
    outcome: { status: "refused" },
  });
  await remove(personaId);
  const denied = await poster(world.origin)(
    "/v1/runtime/private-worlds/start",
    { version: 1, ...world.scope, key: "another", entry: "one" },
    world.player.credential,
  );
  expect(await denied.json()).toMatchObject({ reason: "membership-banned" });
  expect((await account("play_join", { name: "Other" })).error).toBe("player-removed");
  expect((await call("play_join", { token })).error).toBe(true);
  expect((await call("play_look", { token: privateGame.token })).error).toBe(false);
  expect(
    (await client.listTools()).tools.find((t) => t.name === "make_pass")?.description,
  ).toContain("Whoever signs in with the words keeps this person.");
  expect(
    (await reader.listTools()).tools.find((t) => t.name === "play_join")?.description,
  ).toContain("use_pass with their pass before joining as someone new");
});
