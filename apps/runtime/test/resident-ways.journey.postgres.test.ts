// test-tier: 1 (30s)
// test-reason: Starts a database
// test-seconds: 12
// test-claim: A helper feels agreements and endings, and only local witnesses see a rule release its ways.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TalkReceipt } from "@clockgrove/contracts";
import { constructTrustedExecutionContext } from "@clockgrove/contracts/trusted";
import { PostgreSqlWorldOwnerReader } from "@clockgrove/persistence";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect, it } from "vitest";
import { type Json, sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import {
  answer,
  buildBellWorldSource,
} from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { readGuestPerceptions } from "../src/guest-perceptions.js";
import { testPlayerCaller } from "./trusted-context.js";
import { advanceCommand } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import {
  isNativeWorldOwnerChild,
  runNativeWorldOwnerJourney,
} from "./world-owner/native-harness.js";

process.env.NATIVE_RULE_EXECUTION = "on";
const keeper = "beacon.master";
async function ways() {
  const source = await buildBellWorldSource();
  const { manifest, resources } = source;
  const change = async (entry: Json, edit: (value: Json) => void) => {
    const value = decodeResource(resources[entry.path]!, entry.path) as Json;
    edit(value);
    resources[entry.path] = encodeResource(value);
    entry.sha256 = await sha256Hex(resources[entry.path]!);
  };
  for (const id of [keeper, "beacon.desk"])
    await change(
      manifest.actors.find((one: Json) => one.id === id),
      (value) => {
        value.placement.space.id = "beacon.gallery";
      },
    );
  await change(
    manifest.policies.find((one: Json) => one.id === "beacon.perception"),
    (value) => {
      value.actors.push("beacon.lamp", "beacon.desk");
      value.policy.occlusions.push({ observerId: "beacon.desk", modality: "sight" });
    },
  );
  const disclosure = "policies/disclosure.json";
  resources[disclosure] = encodeResource({
    type: "clockgrove.disclosure-policy",
    schemaVersion: 1,
    actors: [{ actorId: keeper, withhold: [] }],
  });
  manifest.policies.push({
    id: "beacon.disclosure",
    version: 1,
    path: disclosure,
    sha256: await sha256Hex(resources[disclosure]),
  });
  const rule = answer(keeper, "sound", "VisitorSpeech", null, "character.let-go", {});
  for (const { path } of manifest.rules) delete resources[path];
  const path = "rules/release.json";
  const bytes = encodeResource(rule);
  resources[path] = bytes;
  manifest.rules = [{ id: rule.id, path, version: 1, sha256: await sha256Hex(bytes) }];
  return editVisitorPolicy(source, (policy) => ({
    ...policy,
    spaces: policy.spaces.map(({ denyEntry: _, ...room }) =>
      room.id !== "beacon.gallery"
        ? room
        : {
            ...room,
            exits: [
              ...room.exits,
              { name: "wall", to: "beacon.hall", way: { high: true } },
              { name: "rope", to: "beacon.hall", way: { steady: true } },
              { name: "gate", to: "beacon.hall", way: { steady: true } },
            ],
          },
    ),
    entities: policy.entities.map((item) =>
      item.id === keeper ? { ...item, manner: { heeds: ["leg-up", "hold", "steady"] } } : item,
    ),
  }));
}
it("remembers support and sees a resident let go only here", async ({ onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), "resident-ways-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  if (!isNativeWorldOwnerChild()) await writePack(directory, await ways());
  await runNativeWorldOwnerJourney(
    directory,
    async (owner) => {
      const { sql, submit, scope, world } = owner;
      await sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants||
          ARRAY['runtime:world-observe','runtime:world-command','runtime:world-inspect'])),
        privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}';`);
      const revision = async () =>
        BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
      const act = async (key: string, type: string, fields: object = {}) => {
        const result = await submit({
          ...advanceCommand(world, key, 0n, await revision()),
          type,
          payload: { schemaVersion: 1, ...fields },
        });
        expect(result.status, JSON.stringify([key, result.body])).toBe(200);
      };

      const perceives = async () => {
        const [principalId, worldMembershipId, personaId] = (
          await owner.sql(`SELECT principal_id||' '||membership_id||' '||persona_id
        FROM clockgrove.world_memberships WHERE principal_id='principal-runtime'`)
        ).split(" ");
        const context = constructTrustedExecutionContext({
          version: 1,
          ...owner.scope,
          principalId,
          worldMembershipId,
          personaId,
          ...testPlayerCaller,
          roles: ["member", "world-guest"],
          grants: ["runtime:world-command", "runtime:world-observe"],
          privacyCeiling: { version: 1, allowedCategories: ["public_scene"] },
          correlationId: "perceives",
          requestId: "perceives",
          codeVersion: "test",
          protocolVersion: 1,
        } as never);
        return owner.withSqlClient((client) =>
          readGuestPerceptions(
            client,
            new PostgreSqlWorldOwnerReader(client),
            undefined,
            owner.scope as never,
            context,
          ),
        );
      };
      const fault = (on: boolean) =>
        owner.request(
          `/scene/perception-fault?${new URLSearchParams({ ...scope, on: String(on) })}`,
          null,
        );
      const settle = async () => {
        const passes = await owner.request(
          `/scene/perception-passes?${new URLSearchParams(scope)}`,
          null,
        );
        expect(passes.status).toBe(200);
      };

      const ask = (kind: string, exit: string) =>
        act(kind, "visitor.commons", { action: { kind, exit, personId: keeper } });
      const notices = async () => {
        await settle();
        return JSON.parse(
          await sql(`SELECT coalesce(json_agg(json_build_array(actor_id,payload#>'{perceived,wayHelp}') ORDER BY actor_sequence),'[]')
  FROM clockgrove.cognitive_events WHERE payload->'perceived' ? 'wayHelp'`),
        );
      };
      const pair = (help: string, exit: string) =>
        ["helping", "ended"].map((state) => [
          keeper,
          [{ help, exit, beneficiary: "persona-runtime", state }],
        ]);
      await act("join", "visitor.join");
      await act("enter", "visitor.move", { exit: "north" });
      await ask("leg-up", "wall");
      expect(await notices()).toEqual(pair("leg-up", "wall").slice(0, 1));
      await act("cross", "visitor.move", { exit: "wall" });
      const leg = pair("leg-up", "wall");
      expect(await notices()).toEqual(leg);
      await act("return", "visitor.move", { exit: "north" });
      expect((await fault(true)).status).toBe(200);
      await ask("steady", "rope");
      await act("withdraw", "visitor.commons", { action: { kind: "let-go" } });
      expect(await notices()).toEqual(leg);
      expect((await fault(false)).status).toBe(200);
      await ask("hold-open", "gate");
      const gate = pair("hold-open", "gate");
      const earlier = [...leg, ...pair("steady", "rope")];
      expect(await notices()).toEqual([...earlier, gate[0]]);
      await act("release", "visitor.say", { text: "Let go now." });
      for (const pass of ["perception-passes", "rule-passes"])
        expect(
          (await owner.request(`/scene/${pass}?${new URLSearchParams(scope)}`, null)).status,
        ).toBe(200);
      expect(
        await sql(
          "SELECT string_agg(disposition||coalesce(reason,''),',') FROM clockgrove.rule_firings",
        ),
      ).toBe("committed");
      expect(
        await sql(
          "SELECT attribution->>'effectiveActorId' FROM clockgrove.events WHERE event_type='way.released'",
        ),
      ).toBe(keeper);
      await expectHistoryReplayInert(owner);
      expect(await notices()).toEqual([...earlier, ...gate]);
      expect(
        JSON.parse(
          await sql(`SELECT json_agg(json_build_array(actor_id,payload#>>'{perceived,actorId}',payload#>'{perceived,releasedWays}') ORDER BY actor_id)
 FROM clockgrove.cognitive_events WHERE event_type='PerceptionRecorded' AND payload->>'sourceEventType'='way.released'`),
        ),
      ).toEqual([
        [keeper, keeper, ["gate"]],
        ["beacon.pilot", keeper, ["gate"]],
      ]);
      expect((await perceives()).perceived.join(" ")).toContain("lets go of gate.");
      const post = (path: string, fields: object) =>
        owner.request(`/v1/runtime/${path}`, {
          version: 1,
          ...scope,
          ...fields,
        });
      const created = await post("conversations/create", { actorId: keeper });
      expect(created.status, JSON.stringify(created.body)).toBe(200);
      const { sessionId } = created.body as { sessionId: string };
      const reply = await post("talk", {
        sessionId,
        messageId: "question",
        text: "Who did you help in the gallery?",
      });
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      for (const state of ["began", "stopped"])
        expect((reply.body as TalkReceipt).reply.text).toContain(
          `I ${state} helping persona-runtime at gate (hold-open)`,
        );
    },
    { referenceModel: true },
  );
});
