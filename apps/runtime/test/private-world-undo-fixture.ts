import { cp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { decodeCanonicalNode, encodeCanonicalNode } from "@clockgrove/contracts";
import { decodeResource, encodeResource } from "@clockgrove/world-pack-sdk";
import { expect } from "vitest";
import { sha256Hex } from "../../../packages/simulator/test/fixtures/lamp-hall.js";
import type { LocalWorldReady } from "../local/world.js";
import { localWorldSource } from "../local/world-pack.js";
import { guestScope, poster } from "./guest-shared-world.js";
import { type Call, HOUR } from "./wickerfold-world.js";

export type Scope = Awaited<ReturnType<typeof guestScope>>;
export interface Player {
  readonly token: string;
  readonly personaId: string;
}
/** A private world, and the guest who started it, in it. */
export interface Mine extends Player {
  readonly scope: Scope;
  readonly invitation: string;
}

type Edits = Readonly<Record<string, (resource: any) => void>>;

/** A copy of the pack at `source` under `directory`, with these of its files changed and streams added. */
export async function packWith(
  source: string,
  directory: string,
  policies: Edits,
  {
    archetypes = {},
    randomStreams = [],
    facts,
  }: { archetypes?: Edits; randomStreams?: string[]; facts?: object[] } = {},
) {
  const pack = path.join(directory, "pack");
  await cp(source, pack, { recursive: true });
  const read = async (name: string) =>
    decodeResource(await readFile(path.join(pack, name)), name) as any;
  const write = async (name: string, value: unknown) => {
    const bytes = encodeResource(value);
    await writeFile(path.join(pack, name), bytes);
    return sha256Hex(bytes);
  };
  const manifest = await read("manifest.json");
  if (facts) manifest.facts = facts;
  for (const name of randomStreams)
    manifest.randomStreams.push({ ...manifest.randomStreams[0], name, seed: name });
  for (const [list, edits] of Object.entries({ policies, archetypes }))
    for (const [name, edit] of Object.entries(edits)) {
      const file = `${list}/${name}.json`;
      const resource = await read(`resources/${file}`);
      edit(resource);
      manifest[list].find((entry: { path: string }) => entry.path === file).sha256 = await write(
        `resources/${file}`,
        resource,
      );
    }
  await write("manifest.json", manifest);
  await write("manifest.json", (await localWorldSource(pack, "undo")).manifest);
  return pack;
}

/** Private worlds started from `world`, and what their players and its owner do there. */
export function undoing(
  world: LocalWorldReady,
  call: Call,
  sql: (query: string) => Promise<string>,
) {
  const post = poster(world.origin);
  /** What an act came to. A slow machine may answer later: the retry asks again and never does it twice. */
  const outcome = async (tool: string, { token }: Player, args: object) => {
    let { outcome } = (await call(tool, { token, ...args })).value;
    while (outcome.status === "pending" && outcome.retry)
      outcome = (await call("play_act", { token, retry: outcome.retry })).value.outcome;
    return outcome;
  };
  const act = (who: Player, kind: string, args: object = {}) =>
    outcome("action", who, { kind, ...args });
  const owner = async (route: string, body: object): Promise<any> =>
    (await post(`/v1/runtime/${route}`, body, world.owner.credential)).json();
  return {
    act,
    owner,
    undo: (who: Player) => act(who, "undo"),
    say: (who: Player, text: string) => outcome("say", who, { text }),
    go: (who: Player, exit: string) => outcome("go", who, { exit }),
    /** One command over HTTP with nothing read around it; answers its ID, once it came to `status`. */
    async command(
      scope: Scope,
      who: Player,
      type: string,
      payload: object = {},
      status = "committed",
      commandId: string = crypto.randomUUID(),
      expected: { partitionRevision?: bigint } = {},
    ) {
      const { spaceId: _space, ...target } = scope as typeof world.scope;
      const [epoch = "", membership] = (
        await sql(`SELECT concat_ws(' ', min(routing_epoch), (SELECT min(membership_id) FROM clockgrove.world_memberships
            WHERE world_id = '${target.worldId}' AND persona_id = '${who.personaId}'))
          FROM clockgrove.timeline_partitions WHERE world_id = '${target.worldId}'`)
      ).split(" ");
      const response = await post(
        "/v1/runtime/commands",
        {
          ...{ schemaVersion: 1, ...scope, routingEpoch: epoch, authorityEpoch: epoch },
          command: encodeCanonicalNode({
            schemaVersion: 1,
            commandId,
            type,
            target: { version: 1, ...target, kind: "world", id: target.worldId },
            expected,
            issuedAt: new Date().toISOString(),
            context: { version: 1, correlationId: commandId, requestId: commandId },
            attribution: {
              effectiveActorId: who.personaId,
              causalRootActionId: commandId,
              ...(membership && { personaId: who.personaId, worldMembershipId: membership }),
            },
            payload: { schemaVersion: 1, ...payload },
          }),
        },
        who.token,
      );
      const body = await response.text();
      expect([response.ok, body]).toEqual([
        status === "committed" || status === "waiting",
        expect.stringContaining(status),
      ]);
      if (
        type === "visitor.commons" &&
        status === "committed" &&
        "action" in payload &&
        (payload.action as { kind: string }).kind === "undo"
      ) {
        const { events } = decodeCanonicalNode(JSON.parse(body)) as {
          events: { type: string; payload: { fact?: unknown } }[];
        };
        const fact = events.find((event) => event.type === "visitor.commons")?.payload.fact;
        expect(fact).toMatchObject({ action: "undone" });
        expect(fact).not.toHaveProperty("closures");
      }
      return commandId;
    },
    look: async ({ token }: Player) => (await call("scene", { token })).value,
    async start(entry = "invited"): Promise<Mine> {
      const { token, invitation, personaId } = (await call("play_start", { entry })).value;
      return { token, invitation, personaId, scope: await guestScope(world.origin, token) };
    },
    async hours({ scope }: Mine, hours: number) {
      for (let complete = false; !complete; )
        complete =
          (await owner("clock/advance", { ...scope, throughMs: hours * HOUR })).complete === true;
    },
  };
}
