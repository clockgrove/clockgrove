import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeCanonicalNode } from "@clockgrove/application";
import { decodeResource } from "@clockgrove/world-pack-sdk";
import { expect, type TestContext } from "vitest";
import { buildVisitorWorldSource } from "../../../packages/simulator/test/fixtures/visitor-world.js";
import {
  editVisitorPolicy,
  writePack,
} from "../../../packages/simulator/test/fixtures/winnability.js";
import { putResource } from "./visitor-fixture.js";
import { advanceCommand } from "./world-fixture.js";
import { expectHistoryReplayInert } from "./world-owner/history-replay.js";
import {
  isNativeWorldOwnerChild,
  type NativeWorldOwner,
  runNativeWorldOwnerJourney,
} from "./world-owner/native-harness.js";

export const lamp = "beacon.hammer",
  chest = "beacon.chest",
  jug = "beacon.axe-01",
  desk = "beacon.desk";
export const lid = {
  id: "lid",
  kind: "latch",
  on: { entityId: chest },
  withstands: 10,
  fastened: false,
};
type Source = Awaited<ReturnType<typeof buildVisitorWorldSource>>;
export async function fireScene({ manifest }: Source) {
  manifest.elementClasses = [{ material: "oak", class: "wood", status: "confirmed" }];
  manifest.facts = [
    [jug, "amount", 1],
    [jug, "capacity", 1],
    [jug, "holds", "water"],
    [desk, "material", "oak"],
  ].map(([subject, fact, value]) => ({ subject, fact, value, status: "confirmed" }));
  return { game: { fire: true }, fastenings: [lid] };
}

export async function witness(
  { onTestFinished }: TestContext,
  configure: (source: Source) => Promise<object>,
  play: (w: ReturnType<typeof commands>) => Promise<void>,
) {
  const directory = await mkdtemp(join(tmpdir(), "witness-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  if (!isNativeWorldOwnerChild()) {
    const source = await buildVisitorWorldSource(true);
    // The perception fixture normally makes the keeper a container, preventing its clock-driven walk.
    const path = "archetypes/keeper.json";
    const keeper = decodeResource(source.resources[path]!, path) as {
      components: Record<string, unknown>;
    };
    delete keeper.components["clockgrove.containment"];
    await putResource(source, "archetypes", path, keeper);
    const policy = await configure(source);
    await writePack(
      directory,
      await editVisitorPolicy(source, (p) => ({
        ...p,
        carrying: true,
        mobility: {
          ...p.mobility,
          archetypes: [...p.mobility!.archetypes, { id: "beacon.glass-kind", mobility: "world" }],
        },
        entities: p.entities.map((item) =>
          item.id === lamp || item.id === "beacon.glass" ? { ...item, light: true } : item,
        ),
        ...policy,
      })),
    );
  }
  await runNativeWorldOwnerJourney(directory, async (owner) => {
    await owner.sql(`UPDATE clockgrove.world_memberships SET grants=ARRAY(SELECT DISTINCT unnest(grants||
ARRAY['runtime:world-observe','runtime:world-command','runtime:world-inspect'])),
privacy_ceiling='{"version":1,"allowedCategories":["public_scene","conversation","private_cognition","operator_evidence"]}';`);
    const cmd = commands(owner);
    await cmd.act("join", "visitor.join", { name: "Ada" });
    await play(cmd);
    await expectHistoryReplayInert(owner);
  });
}
function commands({ world, scope, request, submit, sql }: NativeWorldOwner) {
  const revision = async () =>
    BigInt(await sql("SELECT revision FROM clockgrove.partition_states"));
  const command = async (key: string, time = 0n) =>
    advanceCommand(world, key, time, await revision());
  const act = async (key: string, type: string, fields: object = {}, status = 200) => {
    const answer = await submit({
      ...(await command(key)),
      type,
      payload: { schemaVersion: 1, ...fields },
    });
    if (answer.status !== status)
      throw new Error(
        JSON.stringify([
          key,
          await sql(
            "SELECT string_agg(event_type,',' ORDER BY journal_position) FROM clockgrove.events",
          ),
          answer.body,
        ]),
      );
    if (status === 200)
      expect(decodeCanonicalNode(answer.body), key).toMatchObject({
        outcome: "committed",
        ...(type === "visitor.join" && { value: { visitorSpaceId: "beacon.hall" } }),
      });
  };
  const move = (kind: string, objectId: string) =>
    act(kind + objectId, "visitor.mobility", {
      action: { kind, objectId, ...(kind === "placeInContainer" && { containerId: chest }) },
    });
  const ignite = async (targetId: string) => {
    const fields = { action: { kind: "hold", objectId: lamp, targetId } };
    await act("warn", "visitor.commons", fields, 409);
    await act("ignite", "visitor.commons", { ...fields, confirmCommandId: "warn" });
  };
  const advance = async (time: bigint) => {
    const result = await submit(await command("advance" + time, time));
    expect(result.status, JSON.stringify(result.body)).toBe(200);
  };
  const memories = async (field: "lightAction" | "standingSound") => {
    expect(
      (await request(`/scene/perception-passes?${new URLSearchParams(scope)}`, null)).status,
    ).toBe(200);

    return JSON.parse(
      await sql(`SELECT coalesce(json_agg(json_build_array(p.actor_id,p.command_id,p.payload#>>'{perceived,${field}}',p.payload#>>'{perceived,targetId}',p.payload#>>'{perceived,actorId}') ORDER BY p.actor_id,p.actor_sequence),'[]')
FROM clockgrove.cognitive_events p JOIN clockgrove.cognitive_events e ON e.payload#>>'{perceptionIds,0}'=p.event_id AND e.event_type='EpisodeRecorded'
WHERE p.payload#>'{perceived,${field}}' IS NOT NULL`),
    ) as [string, string, string, string | null, string | null][];
  };
  return {
    act,
    move,
    ignite,
    advance,
    memories,
    sql,
    light: () => act("lit", "visitor.sense", { action: { kind: "light", target: lamp } }),
  };
}
