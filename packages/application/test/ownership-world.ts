import type { ObjectId } from "@clockgrove/contracts";
import {
  createWorldState,
  type OwnershipPolicy,
  ownerOf,
  type VisitorIdentity,
  visitorKey,
} from "@clockgrove/domain";
import { serializeNamedRandomState, standingIn, visitorsOf } from "@clockgrove/kernel";
import { expect } from "vitest";
import { scenarioInput, scenarios } from "../../kernel/test/weather-needs.scenario.js";
import {
  executeWorldCommand,
  LivePartition,
  replayPartition,
  visitorView,
  type WorldCommandAppend,
  type WorldCommandStep,
  worldStateHash,
} from "../src/index.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";

const base = await scenarioInput(scenarios.weather);
const start = base.partition.state;
const den = start.entities.find(({ objectId }) => objectId === "den-mouth")!;
const KEEPER = "subject";
const rooms = [den.spaceId, "square"];
const frames = [start.spatialFrames[0]!.frameId, "square-floor"];
const allow = "allow";
const uses = { targetUses: ["strike"], visitorUses: ["strike"], toolUses: ["strike"] };
const item = (id: string, more: object = {}) => ({ id, name: id, description: id, ...more });
const policy = {
  entrySpaceId: rooms[0],
  spaces: [
    { ...item(rooms[0]!), exits: [{ name: "out", to: "square" }] },
    { ...item("square"), exits: [{ name: "in", to: rooms[0] }] },
  ],
  entities: [
    item("jar", { ...uses, article: "the" }),
    ...["hammer", "stone", "bench"].map((id) => item(id, uses)),
    ...["box", "coins", "logs", "bell", "bag", "purse", "vase"].map((id) => item(id)),
    item(KEEPER, { ...uses, name: "Keeper", proper: true }),
    item("stranger", { targetUses: ["strike"] }),
    item("porter", { manner: { heeds: ["take", "drop", "use", "go"] } }),
  ],
  mobility: {
    archetypes: [{ id: "reference.weather", mobility: "world", container: { open: true } }],
    acceptsGifts: [KEEPER, "porter"],
    lids: [{ objectId: "bag", open: false }],
    bindings: [
      {
        policyId: "carry",
        policyVersion: "1",
        scopeType: "world",
        scopeId: "world",
        rules: Object.fromEntries(
          [
            ...["pickup", "drop", "give", "moveWithinSpace", "crossSpace"],
            ...["placeInContainer", "removeFromContainer"],
          ].map((rule) => [rule, allow]),
        ),
      },
    ],
  },
};
const keepers = { kind: "character", objectId: KEEPER as ObjectId } as const;
const ownership: OwnershipPolicy = {
  schemaVersion: 1,
  belongings: [
    ...["bench", "bell", "jar", "purse", "vase"].map((id) => ({
      objectId: id as ObjectId,
      owner: keepers,
    })),
    { objectId: "hammer" as ObjectId, owner: null },
  ],
  open: ["square" as never],
  claims: { standing: "stays", lapse: { afterMs: 5000, warnMs: 1000, tending: ["keep"] } },
};
const unit = (kind: string) => ({
  ...{ kind, one: kind, many: `${kind}s`, mass: 5, splits: true },
  archetypeId: "reference.weather@1",
});
const packOf = (owned: OwnershipPolicy | undefined) => ({
  ...base.pack.pack,
  policy: {
    ...base.pack.pack.policy,
    amounts: { schemaVersion: 1, kinds: [unit("coin"), unit("log")] },
    trading: { schemaVersion: 1 },
    ...(owned && { ownership: owned }),
  },
});
const [x, y] = den.pose.coordinates;
const thing = (objectId: string, more: object = {}, room = 0) => ({
  objectId,
  archetypeId: "reference.weather@1",
  spaceId: rooms[room],
  pose: {
    frameId: frames[room],
    frameVersion: 1,
    coordinates: room === 0 ? [x! + 9n, y!] : [0n, 0n],
  },
  containment: { kind: "object", capacity: 4 },
  physics: {
    movable: true,
    mass: 800,
    material: objectId === "stone" ? "stone" : "glass",
    shape: "box",
    breakable: true,
  },
  ...more,
});
const birth = createWorldState({
  ...start,
  trades: [],
  spatialFrames: [...start.spatialFrames, { ...start.spatialFrames[0]!, frameId: frames[1]! }].sort(
    (a, b) => (a.frameId < b.frameId ? -1 : 1),
  ),
  entities: [
    ...start.entities.map((entity) =>
      entity.objectId === KEEPER ? { ...thing(KEEPER), ...entity } : entity,
    ),
    ...["box", "hammer", "jar", "stone"].map((id) => thing(id)),
    ...["bell", "bench"].map((id) => thing(id, {}, 1)),
    thing("coins", { resource: { kind: "coin", quantity: 9 } }),
    thing("logs", { resource: { kind: "log", quantity: 9 } }),
    thing("purse", { resource: { kind: "coin", quantity: 5 } }),
    thing("bag"),
    thing("porter", { conversationMode: "cognitive" }),
    thing("vase", { containment: { kind: "object", capacity: 1, containerId: "bag" } }),
  ],
} as never);
const partition = {
  ...FIXTURE_SCOPE,
  ...{ tenantId: start.tenantId, worldId: start.worldId, timelineId: start.timelineId },
  ...{ partitionId: start.partitionId, spaceId: den.spaceId },
};
const visitor = (name: string) =>
  ({
    ...{ principalId: `principal-${name}`, worldMembershipId: `member-${name}`, personaId: name },
  }) as unknown as VisitorIdentity;
const [ada, bob] = [visitor("ada"), visitor("bob")];

/** A world whose acts are journaled, live and folded whole alike, under the pack's word on owners. */
class World {
  warningActHash: string | undefined;
  warningId: string | undefined;
  readonly live: LivePartition;
  readonly journal: { readonly type: string; readonly payload: Record<string, unknown> }[] = [];
  readonly behavior;

  constructor(
    owned: OwnershipPolicy | undefined,
    readonly initial = birth,
    readonly map = policy,
    readonly roles?: readonly string[],
  ) {
    this.behavior = packOf(owned);
    this.live = new LivePartition({
      state: this.initial,
      schedules: base.schedules,
      randomState: serializeNamedRandomState(base.randomState),
    });
  }

  get state() {
    return this.live.document.state;
  }

  /**
   * What a visitor, a character by its id, or, for `null`, the world itself does: the refusal, or "".
   * A visitor's plain command may name another as its actor.
   */
  async act(by: VisitorIdentity | string | null, type: string, payload: object, named?: string) {
    const who = by !== null && typeof by === "object" ? by : undefined;
    const { live, behavior, state, map: policy } = this;
    const { revision } = live.head;
    const request = fixtureRequest(
      partition,
      `act-${this.journal.length}-${type}${"confirmCommandId" in payload ? "-yes" : ""}`,
      [],
    );
    const person = { callerKind: "person", authentication: { method: "issuer-token" } };
    const view = who?.personaId ? visitorView(state, who, []) : undefined;
    const attribution = {
      ...request.command.attribution,
      ...(by === null ? {} : { effectiveActorId: named ?? who?.personaId ?? by }),
      ...who,
    };
    let append!: WorldCommandAppend;
    const inputs = {
      ...request.authorityDecision.inputs,
      ...person,
      ...who,
      ...(this.roles && { roles: this.roles }),
    };
    await executeWorldCommand(
      {
        ...request,
        ...(who && {
          authorization: { ...request.authorization, ...person, principalId: who.principalId },
          authorityDecision: {
            ...request.authorityDecision,
            inputs: { ...inputs, grants: ["runtime:world-command"] },
          },
        }),
        command: {
          ...request.command,
          ...{
            schemaVersion: 1,
            type,
            payload: { schemaVersion: 1, ...payload },
          },
          ...{ expected: { partitionRevision: revision }, attribution },
        },
      } as never,
      {
        behavior: { behaviorFor: async () => behavior, visitorPolicyFor: async () => policy },
        ...(who && {
          visitors: {
            contentHash: behavior.contentHash,
            policy,
            spaceDefinitions: rooms.map((id, index) => ({
              ...{ id, version: 1, parent: null, frame: { frameId: frames[index] } },
            })),
          },
        }),
        journal: {
          executeWorldCommand: async (_: unknown, run: WorldCommandStep) => {
            append = run({
              ...{
                warningActHash: this.warningActHash,
                document: live.document,
                live,
                schedules: [],
                revision,
              },
              ...(this.roles && {
                visitorRoles: Object.fromEntries(
                  (state.visitors ?? []).map((body) => [visitorKey(body), this.roles]),
                ),
              }),
              coveredHeadSequence: BigInt(this.journal.length),
              packContentHash: behavior.contentHash,
              holdings: {
                possessions: view?.possessions ?? visitorsOf(state).held(),
                presentPersonas: view?.beside.map(({ personaId }) => personaId) ?? [],
              },
              ...(view && { visitorAnchor: standingIn(view.body), visitorSenses: view.senses }),
            } as never);
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    live.settle(append.outcome === "committed");
    this.warningActHash = undefined;
    this.warningId = undefined;
    if (append.outcome !== "committed") {
      const { refusal } = append.stableResult as {
        refusal: { code: string; reason?: string; actHash?: string };
      };
      if (refusal.actHash) {
        this.warningActHash = refusal.actHash;
        this.warningId = request.command.commandId;
      }
      return `${refusal.code}: ${refusal.reason ?? JSON.stringify(refusal)}`;
    }
    for (const event of append.events)
      this.journal.push({
        ...structuredClone(event),
        attribution: { ...event.attribution, ...attribution },
        partitionSequence: BigInt(this.journal.length) + 1n,
      } as never);
    return "";
  }

  readonly hand = (by: VisitorIdentity, kind: string, objectId: string, more: object = {}) =>
    this.act(by, "visitor.mobility", { action: { kind, objectId, ...more } });
  async confirmedStrike(targetId: string) {
    expect(await this.strike(ada, targetId)).toContain("confirmation-required");
    return this.act(ada, "visitor.use", {
      toolId: "hammer",
      targetId,
      use: "strike",
      confirmCommandId: this.warningId,
    });
  }
  readonly strike = (by: VisitorIdentity, targetId: string) =>
    this.act(by, "visitor.use", { toolId: "hammer", targetId, use: "strike" });
  readonly say = (by: VisitorIdentity, kind: string, more: object) =>
    this.act(by, "visitor.commons", { action: { kind, ...more } });

  readonly ask = (by: VisitorIdentity, action: object) =>
    this.act(by, "visitor.ask", { characterId: "porter", action });

  thing(id: string) {
    return this.state.entities.find(({ objectId }) => objectId === id)!;
  }

  owner(id: string) {
    const found = ownerOf(this.state, this.behavior.policy.ownership, id);
    return found && [found.owner && Object.values(found.owner)[1], found.by];
  }

  /** The journal alone, folded from birth, leaves the same world. */
  async replays() {
    const { journal } = this;
    const { stateHash } = await replayPartition(
      partition as never,
      { state: this.initial, coveredPartitionSequence: 0n },
      BigInt(journal.length),
      {
        events: {
          readPartition: async (
            _: unknown,
            { from = 1n, to = 0n }: { from?: bigint; to?: bigint },
          ) => journal.slice(Number(from) - 1, Number(to)),
        },
      } as never,
    );
    expect(stateHash).toBe(worldStateHash(this.state));
  }
}

export { ada, birth, bob, den, item, KEEPER, keepers, ownership, policy, start, thing, World };
