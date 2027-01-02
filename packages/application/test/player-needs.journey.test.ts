// test-tier: 0
// test-seconds: 3
// test-claim: Authenticated player care, warning receipts, absence and physical contacts produce replayable body facts.

import {
  createWorldState,
  OFFER_STANDS_MS,
  reduceWorldEvent,
  type VisitorIdentity,
  type WorldState,
} from "@clockgrove/domain";
import {
  chooseHarm,
  executeWorldKernel,
  initialWorldElements,
  placeBody,
  recordHolder,
  sensesOf,
  serializeNamedRandomState,
  visitorsOf,
  type WorldKernelInput,
} from "@clockgrove/kernel";
import { expect, it } from "vitest";
import {
  COMFORT_SPEC,
  commandInput,
  wellbeingWorld,
} from "../../kernel/test/wellbeing.scenario.js";
import {
  type CanonicalNode,
  decodeCanonicalNode,
  encodeCanonicalNode,
} from "../src/canonical-node.js";
import {
  createTimelineClockPolicy,
  decodePartitionState,
  executeWorldCommand,
  LivePartition,
  replayPartition,
  type WorldCommandAppend,
  type WorldCommandStep,
  withoutBeliefs,
  witnessedVisit,
} from "../src/index.js";
import { damageReceipt } from "../src/visitor/damage.js";
import { bindPhysicalContacts, settlePlayerClock } from "../src/world-command/player-clock.js";
import { FIXTURE_SCOPE, fixtureRequest } from "./journal-request-fixture.js";
import { PERCEPTION } from "./living-lighthouse.js";

const world = await wellbeingWorld({
  ...COMFORT_SPEC,
  hunger: 0,
  wellbeing: { ...COMFORT_SPEC.wellbeing, urgentThirst: 5 },
});
const pack = world.template.pack.pack;
const identity = (name: string) => ({
  principalId: name,
  personaId: name,
  worldMembershipId: "member-" + name,
});
const policy = {
  entrySpaceId: "zone",
  spaces: [{ id: "zone", name: "Room", description: "Room", exits: [] }],
  entities: ["coat", "food", "water"].map((id) => ({ id, name: id, description: id })),
  playerNeeds: { clothing: ["coat"], diagnosis: "aid" },
  knowHow: [{ id: "aid", name: "First aid", opens: [] }],
};

function session(
  harm = true,
  offer = false,
  borrowed = false,
  {
    battle,
    hazard,
    secretKeyMass,
    tired = false,
    profiles = false,
    tool = false,
    harmSteps,
    round = false,
    unattended = false,
    occluded = false,
  }: {
    battle?: "instant" | "timed";
    hazard?: "rise" | "enter" | "burn" | "inventory";
    secretKeyMass?: boolean;
    unattended?: boolean;
    tired?: boolean;
    profiles?: boolean;
    tool?: boolean;
    round?: boolean | "resident" | "drop";
    occluded?: boolean;
    harmSteps?: {
      battles?: { gameId: string; loss: number }[];
      residents?: boolean;
      deepWater?: number;
      blow?: number;
      fall?: number;
      collapse?: number;
    };
  } = {},
) {
  const { state, schedules } = world;
  const { pose, archetypeId } = state.entities.find((e) => e.objectId === "shelter-10000")!;
  const physical =
    tool || hazard || harmSteps?.residents || round || harmSteps?.fall || harmSteps?.collapse;
  const coat = {
    ...(physical && {
      containment: { kind: "object", capacity: 1 },
      physics: { mass: 500, material: "steel", shape: "box", movable: true, breakable: false },
    }),
    objectId: "coat",
    spaceId: "zone",
    pose,
    archetypeId,
  };
  const behavior = offer
    ? { ...pack, policy: { ...pack.policy, trading: { schemaVersion: 1 } } }
    : borrowed
      ? {
          ...pack,
          policy: {
            ...pack.policy,
            ownership: {
              schemaVersion: 1,
              belongings: [{ objectId: "water", owner: { kind: "persona", personaId: "sam" } }],
            },
          },
        }
      : pack;
  const inventory = hazard === "inventory";
  const goods = round
    ? [
        coat,
        { pose, archetypeId, spaceId: "zone", objectId: "guard", conversationMode: "cognitive" },
        { ...coat, objectId: "club", heldBy: { kind: "character", objectId: "guard" } },
      ]
    : offer
      ? [coat, { ...coat, objectId: "hat" }]
      : inventory
        ? [coat, { ...coat, objectId: "key" }]
        : [coat];
  const parts = harmSteps?.collapse
    ? ["panel", "post"].map((objectId) => ({ ...coat, objectId }))
    : [];
  const supplies = ["food", "water"].map((kind) => ({
    ...coat,
    objectId: kind,
    resource: { kind, quantity: 1 },
  }));
  let start = createWorldState({
    ...state,
    entities: [
      ...state.entities.map((e) =>
        hazard === "enter" && harmSteps?.residents && e.objectId === "exposed-weather"
          ? { ...e, useCondition: { lead: "coat" } }
          : e,
      ),
      ...goods,
      ...parts,
      ...supplies,
    ].sort((a, b) => (a.objectId < b.objectId ? -1 : 1)) as never,
  });
  if (!unattended) {
    for (const name of ["pat", "doc", "sam"])
      start = placeBody(
        start,
        identity(name) as never,
        { kind: "joined", spaceId: "zone" as never },
        ("join-" + name) as never,
        policy,
      );
    start = recordHolder(start, "coat" as never, { kind: "persona", personaId: "pat" as never });
    if (inventory)
      start = recordHolder(start, "key" as never, { kind: "persona", personaId: "pat" as never });
    if (!tool)
      for (const { objectId } of supplies)
        start = recordHolder(start, objectId as never, {
          kind: "persona",
          personaId: "pat" as never,
        });
    if (offer)
      start = recordHolder(start, "hat" as never, { kind: "persona", personaId: "sam" as never });
  }
  const fuels = inventory ? ["coat", "food", "key", "water"] : ["post"];
  const materials =
    hazard === "burn" || inventory
      ? initialWorldElements(
          {
            entities: fuels.map((id) => ({ id })),
            fire: true,
            elementClasses: [{ material: "cloth", class: "cloth" }],
            facts: fuels.map((subject) => ({
              subject,
              fact: "material",
              value: "cloth",
              status: "confirmed" as const,
            })),
          },
          0n,
          pack.policy.decisionIntervalMs,
        )!
      : undefined;
  const elements = materials
    ? {
        ...materials,
        things: Object.fromEntries(
          fuels.map((id) => [id, { heat: "burning", wetness: "dry", burnt: 1 } as const]),
        ),
      }
    : hazard &&
      initialWorldElements({ entities: [] }, 0n, pack.policy.decisionIntervalMs, [
        {
          spaceId: hazard === "enter" ? "pool" : "zone",
          levels: ["Dry", "Deep"],
          level: hazard === "enter" ? 1 : 0,
          phase: 0,
          every: 1,
          deepAt: 1,
          driver: "rise",
        },
      ]);
  const initial = createWorldState({
    ...(elements && { elements }),
    ...start,
    ...(parts.length && {
      structure: [
        { id: "panel", part: "panel", restsOn: ["post"], joinedTo: [], bears: 0 },
        { id: "post", part: "post", restsOn: [], joinedTo: [], bears: 5000 },
      ] as const,
    }),
    ...(offer && {
      trades: [
        {
          tradeId: "incoming",
          personaId: "sam",
          toPersonaId: "pat",
          give: { objectId: "hat" },
          want: { objectId: "coat" },
          deadline: OFFER_STANDS_MS as never,
        },
        {
          tradeId: "swap",
          personaId: "pat",
          toPersonaId: "sam",
          give: { objectId: "coat" },
          want: { objectId: "hat" },
          deadline: OFFER_STANDS_MS as never,
        },
      ],
    }),
    visitors: (start.visitors ?? []).map((b) => ({
      ...b,
      ...(tired && b.personaId === "pat" && { tiredUntil: 20000n as typeof state.simulationTime }),
      ...(b.personaId === "doc" && { knowHow: ["aid"] }),
      ...(offer && b.personaId === "pat" && { needs: { ...b.needs!, health: 0 } }),
    })),
  });
  const defeat = { name: "Defeat", says: "You lost.", result: "loss", others: "neither" };
  const installed = {
    ...(profiles && {
      bodies: [
        { id: "visitor" },
        { id: "clock", needs: ["water"], mendedBy: "coat", tiredness: false },
        { id: "worker", needs: ["food"], tiredness: { limit: 4, restMs: 5000, easeOnEat: true } },
      ],
    }),
    ...(battle && {
      games: [
        {
          id: "siege",
          name: "Siege",
          about: "Hold out.",
          players: { min: profiles ? 2 : 1, max: 2 },
          ...(profiles && {
            starts: {
              allocation: { by: "order" },
              initial: [
                { id: "first", body: "clock" },
                { id: "second", body: "worker" },
              ],
              late: { refuse: "Full." },
            },
          }),
          start: { on: "players" },
          atOnce: 1,
          endings: [
            {
              ...defeat,
              id: "end",
              how: "Defeated.",
              who: "any",
              when:
                battle === "instant"
                  ? { is: "thing-state", thing: "nowhere", state: "gone" }
                  : { is: "elapsed", ms: profiles ? 2000 : 100 },
            },
          ],
          givingUp: defeat,
          agreeing: defeat,
        },
      ],
    }),
    ...(tired && { tiredness: { limit: 2, restMs: 10000, easeOnEat: true } }),
    ...policy,
    ...(tool && {
      entities: policy.entities.map((entity) =>
        entity.id === "coat"
          ? { ...entity, toolUses: ["consume"] }
          : { ...entity, targetUses: ["consume"], visitorUses: ["consume"] },
      ),
    }),
    ...(inventory && {
      entities: [...policy.entities, { id: "key", name: "key", description: "key" }],
      spaces: [
        {
          ...policy.spaces[0],
          exits: [
            {
              name: "gate",
              to: "pool",
              requires: { entityId: "key", state: "held", reason: "Bring the key." },
            },
          ],
        },
        { id: "pool", name: "Pool", description: "Pool", exits: [] },
      ],
    }),
    ...(hazard === "enter" && {
      spaces: [
        { ...policy.spaces[0], exits: [{ name: "down", to: "pool" }] },
        { id: "pool", name: "Pool", description: "Pool", exits: [{ name: "up", to: "zone" }] },
      ],
    }),
    ...(round && {
      residentRounds: [
        {
          actorId: "guard",
          startSpaceId: "zone",
          intervalMs: 100,
          repeat: true,
          steps: [
            {
              kind: round === "drop" ? "drop" : "strike",
              objectId: "club",
              ...(round === "resident" && { targetId: "exposed-weather" }),
            },
          ],
        },
      ],
    }),
    ...((parts.length || round || harmSteps?.residents) && {
      entities: [
        ...policy.entities,
        ...["exposed-weather", ...(round ? ["club", "guard"] : [])].map((id) => ({
          id,
          name: id,
          description: id,
        })),
        ...parts.map(({ objectId: id }) => ({ id, name: id, description: id })),
      ],
    }),
    ...(harmSteps && { playerNeeds: { ...policy.playerNeeds, harmSteps } }),
    ...((offer || physical) && {
      mobility: {
        acceptsGifts: [],
        archetypes: [{ id: archetypeId.split("@")[0], mobility: "world" }],
        bindings: [
          {
            policyId: "carry",
            policyVersion: "1",
            scopeType: "world",
            scopeId: "world",
            rules: {
              ...(physical && { drop: "allow", pickup: "allow" }),
              ...((inventory || hazard === "enter") && { crossSpace: "allow" }),
              give: "allow",
              moveWithinSpace: "allow",
            },
          },
        ],
      },
    }),
    ...(harm && { harm: true }),
  };
  // During this journey Pat is still busy with an earlier act.
  const now = initial.simulationTime;
  const clockPolicy = harmSteps &&
    !physical && {
      ...createTimelineClockPolicy(
        {
          epoch: now,
          wallEpoch: "1970-01-01T00:00:00.000Z",
          simulationMillisecondsPerWallMillisecond: 1,
          decisionIntervalMs: 100n,
        },
        now,
        0n,
      ),
      shared: { start: now, busy: [{ personaId: "pat", until: now + 100n }] },
    };
  let document = new LivePartition({
    state: initial,
    schedules,
    randomState: serializeNamedRandomState(world.template.randomState),
  }).document;
  const journal: unknown[] = [];
  const warnings = new Map<string, string>();
  let count = 0;
  const body = (name = "pat") => visitorsOf(document.state).body(identity(name) as never)!;
  async function run(
    name: string,
    action: Record<string, unknown>,
    confirmCommandId?: string,
    type = "visitor.care",
  ) {
    const who = identity(name);
    const scope = {
      ...FIXTURE_SCOPE,
      ...who,
      tenantId: state.tenantId,
      worldId: state.worldId,
      timelineId: state.timelineId,
      partitionId: state.partitionId,
      spaceId: "zone",
    };
    const id = "act-" + ++count;
    const request = fixtureRequest(scope, id, []);
    const person = { callerKind: "person", authentication: { method: "issuer-token" } };
    const visiting = type !== "world.advance";
    const revision = document.state.revision;
    let append!: WorldCommandAppend;
    await executeWorldCommand(
      {
        ...request,
        ...(visiting && {
          authorization: { ...request.authorization, ...person },
          authorityDecision: {
            ...request.authorityDecision,
            inputs: {
              ...request.authorityDecision.inputs,
              ...person,
              ...who,
              grants: ["runtime:world-command"],
            },
          },
        }),
        command: {
          ...request.command,
          schemaVersion: 1,
          type,
          expected: { partitionRevision: revision },
          attribution: {
            ...request.command.attribution,
            ...(visiting && { ...who, effectiveActorId: name }),
          },
          payload: {
            schemaVersion: 1,
            ...(type === "visitor.care" ? { action } : action),
            ...(confirmCommandId && { confirmCommandId }),
          },
        },
      } as never,
      {
        ...(type === "visitor.referee" && {
          referee: {
            alias: "judge",
            words: {
              alias: "words",
              around: {
                people: ["pat", "sam"].filter((id) => id !== name).map((id) => ({ id, name: id })),
                residents: [],
                passed: [],
              },
            },
          },
        }),
        ...(harmSteps?.residents && {
          perception: {
            policyFor: async () => ({
              policyVersion: "eyes@1",
              actors: ["exposed-weather", "sheltered-weather"],
              modality: "sight",
              modalities: {},
              policy: {
                version: 3,
                modalities: [{ modality: "sight", range: 1000 }],
                viewers: [],
                subscribers: [],
                attention: [],
                occlusions: occluded ? [{ observerId: "exposed-weather", modality: "sight" }] : [],
                access: [],
              },
            }),
          },
        }),
        dueWork: { pendingWork: async () => ({}) },
        behavior: {
          behaviorFor: async () => behavior,
          visitorPolicyFor: async () => installed,
          spacesFor: async () => [{ id: "zone", version: 1 }],
        },
        ...(visiting && {
          visitors: {
            policy: installed,
            ...(secretKeyMass && {
              facts: [{ subject: "key", fact: "mass", value: 20, secret: true }],
            }),
            spaceDefinitions: [
              { id: "zone", version: 1, frame: state.spatialFrames[0] },
              ...(inventory || hazard === "enter"
                ? [{ id: "pool", version: 1, frame: state.spatialFrames[0] }]
                : []),
            ],
            contentHash: behavior.contentHash,
          },
        }),
        journal: {
          executeWorldCommand: async (_: unknown, step: WorldCommandStep) => {
            append = step({
              document,
              ...(battle && { players: document.state.visitors }),
              ...(profiles && { visitorListeners: document.state.visitors }),
              ...((round || hazard || battle) &&
                !visiting && { live: new LivePartition(document) }),
              clockPolicy,
              revision,
              schedules: document.schedules,
              coveredHeadSequence: BigInt(journal.length),
              packContentHash: behavior.contentHash,
              holdings: {
                possessions: visitorsOf(document.state).held(),
                presentPersonas: unattended
                  ? []
                  : ["pat", "sam", "doc"].filter((id) => id !== name),
              },
              visitorAnchor: body(name)?.spaceId,
              warningActHash: confirmCommandId && warnings.get(confirmCommandId),
            } as never);
            return { value: append.stableResult, events: [], projectionDelta: null };
          },
        },
      } as never,
    );
    const result = append.stableResult as {
      status: string;
      refusal?: { code: string; actHash?: string };
      signs?: unknown;
      condition?: unknown;
    };
    if (result.refusal?.actHash) warnings.set(id, result.refusal.actHash);
    if (append.outcome === "committed") {
      document = decodePartitionState(append.state!);
      for (const event of append.events)
        journal.push({ ...structuredClone(event), partitionSequence: BigInt(journal.length + 1) });
      const replay = await replayPartition(
        scope as never,
        { state: initial, coveredPartitionSequence: 0n },
        BigInt(journal.length),
        { events: { readPartition: async () => journal } } as never,
      );
      expect(replay.state).toEqual(document.state);
    } else expect(append.events).toEqual([]);
    return {
      ...result,
      id,
      memories: append.perceptions?.perceptions?.map((e) => e.draft),
      events: append.events,
      delta: append.projectionDelta,
    };
  }
  const menu = (name: string, type = "visitor.care") =>
    run(name, { action: "What now?" }, undefined, "visitor.referee").then(
      () => expect.unreachable("expected a choice of acts"),
      ({ prepared }) =>
        prepared.request.menu.acts
          .filter((act: { type: string }) => act.type === type)
          .map(({ says }: { says: string }) => says),
    );
  return {
    menu,
    run,
    body,
    revision: () => document.state.revision,
    resident: () =>
      document.state.wellbeing?.entries.find((e) => e.objectId === "exposed-weather")?.health,
    uses: () => document.state.entities.find((e) => e.objectId === "club")?.damage?.uses,
    stock: (id: string) =>
      document.state.entities.find((e) => e.objectId === id)?.resource?.quantity,
    coatHolder: () => document.state.entities.find(({ objectId }) => objectId === "coat")?.heldBy,
    offers: () => document.state.trades?.map(({ tradeId }) => tradeId),
    advance: (targetTime: bigint) =>
      run("pat", { targetTime, maxInputs: 1000, maxEvents: 1000 }, undefined, "world.advance"),
  };
}

it("reports needs at resident boundaries only to the player", async () => {
  const { run, advance } = session();
  await advance(1333n);
  const check = await run("pat", { kind: "condition" });
  expect(check.condition).toMatchObject({
    hunger: 6,
    thirst: 6,
    health: 9500,
    tired: true,
    fatal: false,
  });
  expect(check.events[0]!.payload).toEqual({ action: { kind: "condition" } });
});

it("offers only personal care and what the visitor sees of others", async () => {
  const { advance, run, menu } = session();
  expect(await menu("pat")).toEqual(["wear coat", "look at sam"]);
  await run("pat", { kind: "wear", objectId: "coat" });
  await run("pat", { kind: "injure", agree: ["harm"] });
  await advance(1333n);
  expect(await menu("pat")).toEqual([
    "remove coat",
    "eat from food",
    "drink from water",
    "treat myself",
    "look at sam",
  ]);
  expect(await menu("sam")).toEqual(["look at pat", "treat pat"]);
  await run("pat", { kind: "treat", personaId: "pat" });
  expect(await menu("sam")).toEqual(["look at pat"]);
});

it("rechecks permission for held water after its owner withdraws consent", async () => {
  const { run, advance, menu, stock, revision } = session(true, false, true);
  await advance(1333n);
  const consent = (kind: string) =>
    run("sam", { action: { kind, objectId: "water", to: "pat" } }, undefined, "visitor.commons");
  expect((await consent("own-allow")).status).toBe("committed");
  expect(await menu("pat")).toContain("drink from water");
  expect((await consent("own-disallow")).status).toBe("committed");
  const before = revision();
  expect(await menu("pat")).not.toContain("drink from water");
  const drink = { kind: "drink", objectId: "water" };
  expect((await run("pat", drink)).refusal?.code).toBe("not-yours");
  expect(stock("water")).toBe(1);
  expect(revision()).toBe(before);
  await consent("own-allow");
  expect((await run("pat", drink)).status).toBe("committed");
  expect(stock("water")).toBe(0);
});

it("records personal crossings and consumes only held matching supplies on replay", async () => {
  const { run, advance, stock, revision } = session();
  const drink = { kind: "drink", objectId: "water" };
  expect((await run("pat", drink)).status).toBe("refused");
  await advance(1333n);
  expect((await run("pat", { kind: "condition" })).condition).toMatchObject({
    thirsty: true,
    hungry: false,
    critical: false,
    ill: false,
    injured: false,
    thresholds: [{ need: "thirsty", entered: true, at: "1000" }],
  });
  expect((await run("sam", drink)).status).toBe("refused");
  expect((await run("pat", { kind: "eat", objectId: "water" })).status).toBe("refused");
  expect(stock("water")).toBe(1);
  const before = revision();
  expect((await run("pat", drink)).delta).toEqual({
    fromRevision: String(before),
    toRevision: String(before + 1n),
  });
  expect((await run("pat", { kind: "eat", objectId: "food" })).delta).toEqual({
    fromRevision: String(before + 1n),
    toRevision: String(before + 2n),
  });
  expect(revision()).toBe(before + 2n);
  expect([stock("food"), stock("water")]).toEqual([0, 0]);
  expect((await run("pat", { kind: "condition" })).condition).toMatchObject({
    hunger: 0,
    thirst: 0,
    thirsty: false,
    tired: false,
    thresholds: [{ need: "thirsty", entered: false, at: "1333" }],
  });
  await advance(2666n);
  expect((await run("pat", drink)).status).toBe("refused");
});

it("hides the gate when the walker sees the key burn despite its secret mass", async () => {
  const { advance, menu } = session(true, false, false, {
    hazard: "inventory",
    secretKeyMass: true,
  });
  expect(await menu("pat", "visitor.move")).toHaveLength(1);
  await advance(pack.policy.decisionIntervalMs * 2n);
  expect(await menu("pat", "visitor.move")).toEqual([]);
});

it("keeps burned keys, meals and clothing out of living acts and offers", async () => {
  const { run, advance, menu, stock } = session(true, false, false, { hazard: "inventory" });
  expect(await menu("pat", "visitor.move")).toHaveLength(1);
  expect((await run("pat", { kind: "wear", objectId: "coat" })).status).toBe("committed");
  const examine = () => run("sam", { target: "pat" }, undefined, "visitor.examine");
  expect(await examine()).toMatchObject({
    examined: { text: expect.stringContaining("They wear ") },
  });
  const fire = await advance(pack.policy.decisionIntervalMs * 2n);
  expect(fire.events.some((e) => e.type === "elements.changed")).toBe(true);
  expect((await run("pat", { kind: "condition" })).condition).toMatchObject({
    warm: false,
    worn: [],
  });
  expect(await examine()).toMatchObject({
    examined: { text: expect.not.stringContaining("They wear ") },
  });
  expect(await menu("pat")).toEqual(["look at sam"]);
  expect(await menu("pat", "visitor.move")).toEqual([]);
  const reason = "It has burned to ash.";
  for (const [kind, objectId] of [
    ["eat", "food"],
    ["drink", "water"],
    ["wear", "coat"],
  ]) {
    expect((await run("pat", { kind, objectId })).refusal).toMatchObject({
      code: "unusable",
      reason,
    });
  }
  expect((await run("pat", { exit: "gate" }, undefined, "visitor.move")).refusal).toMatchObject({
    code: "state-condition",
    reason,
  });
  expect([stock("food"), stock("water")]).toEqual([1, 1]);
  expect((await run("sam", { kind: "eat", objectId: "food" })).refusal).toMatchObject({
    code: "unreachable",
  });
});

it("uses only worn clothing for warmth", async () => {
  const { run, body } = session();
  expect((await run("pat", { kind: "condition" })).condition).toMatchObject({ warm: false });
  expect((await run("sam", { kind: "wear", objectId: "coat" })).status).toBe("refused");
  await run("pat", { kind: "wear", objectId: "coat" });
  expect(body().needs?.worn).toEqual(["coat"]);
  expect((await run("pat", { kind: "condition" })).condition).toMatchObject({ warm: true });
  await run("pat", { kind: "remove", objectId: "coat" });
  expect(body().needs?.worn).toEqual([]);
});

it("shows illness, harm and treatment but reserves causes for diagnosis", async () => {
  const { run, advance, body } = session();
  const observe = { kind: "observe", personaId: "pat" };
  const hit = await run("pat", { kind: "injure", agree: ["harm"] });
  await advance(8000n);
  expect((await run("sam", observe)).signs).toEqual({
    worn: [],
    injured: true,
    ill: true,
    treated: false,
    dead: false,
  });
  const diagnosis = await run("doc", observe);
  expect(diagnosis.signs).toMatchObject({
    causes: { injury: hit.events[0]!.eventId, illness: body().needs!.illness },
  });
  expect(JSON.stringify(diagnosis.events[0]!.payload)).not.toContain("causes");
  const care = await run("doc", { kind: "treat", personaId: "pat" });
  expect((await run("doc", observe)).signs).toMatchObject({
    injured: false,
    ill: false,
    causes: { treatment: care.events[0]!.eventId },
  });
});

it("requires lasting consent and a fresh personal fatal warning", async () => {
  const { run, advance, body } = session();
  const lasting = { kind: "lasting", agree: ["harm", "lasting"] };
  expect((await session(false).run("pat", lasting)).refusal?.code).toBe("no-harm");
  const partial = { kind: "lasting", agree: ["harm"] };
  const warning = await run("pat", partial);
  expect(warning.refusal?.code).toBe("confirmation-required");
  expect(body().needs?.injury).toBeUndefined();
  expect((await run("sam", partial, warning.id)).refusal?.code).toBe("invalid-input");
  expect((await run("pat", lasting, warning.id)).refusal?.code).toBe("invalid-input");
  await run("pat", lasting);
  expect(body().needs?.injury?.lasting).toBe(true);
  await advance(8000n);
  const fatal = { kind: "fatal", agree: ["harm", "fatal"] };
  const first = await run("pat", fatal);
  expect(first.refusal?.code).toBe("confirmation-required");
  expect(body().needs?.diedBy).toBeUndefined();
  expect((await run("sam", fatal, first.id)).refusal?.code).toBe("invalid-input");
  await advance(9000n);
  expect((await run("pat", fatal, first.id)).refusal?.code).toBe("invalid-input");
  const warned = await run("pat", fatal);
  const died = await run("pat", fatal, warned.id);
  expect(body().needs?.diedBy).toBe(died.events[0]!.eventId);
  expect((await run("pat", {}, undefined, "visitor.leave")).refusal?.code).toBe("policy-denied");
});

it("ends the offers of a player who dies", async () => {
  const { run, offers, coatHolder } = session(true, true);
  const accept = { action: { kind: "trade-accept", tradeId: "swap" } };
  // Both goods are in hand. The same exchange can settle while Pat is alive.
  const alive = session(true, true);
  const control = await alive.run("sam", accept, undefined, "visitor.commons");
  expect(control.events[0]?.type).toBe("visitor.commons");
  expect(alive.coatHolder()).toEqual({ kind: "persona", personaId: "sam" });
  expect(offers()).toEqual(["incoming", "swap"]);
  const fatal = { kind: "fatal", agree: ["harm", "fatal"] };
  const warned = await run("pat", fatal);
  expect(warned.refusal?.code).toBe("confirmation-required");
  expect(offers()).toEqual(["incoming", "swap"]);
  const died = await run("pat", fatal, warned.id);
  expect(died.events.map(({ type }) => type)).toEqual([
    "visitor.care",
    "trade.lapsed",
    "trade.lapsed",
  ]);
  expect(
    died.events
      .slice(1)
      .map(({ payload }) =>
        decodeCanonicalNode((payload as { kernelEvent: CanonicalNode }).kernelEvent),
      ),
  ).toMatchObject([{ payload: { tradeId: "incoming" } }, { payload: { tradeId: "swap" } }]);
  const late = await run("sam", accept, undefined, "visitor.commons");
  expect(late.refusal?.code).toBe("unknown-offer");
  expect(coatHolder()).toEqual({ kind: "persona", personaId: "pat" });
  expect(offers()).toEqual([]);
});

it("pauses only the assigned body's needs and uses each player's recovery interval", async () => {
  const { run, advance, body } = session(true, false, false, {
    battle: "timed",
    tired: true,
    profiles: true,
  });
  const play = async (name: string, action: Record<string, string>) =>
    expect((await run(name, { action }, undefined, "visitor.commons")).status).toBe("committed");
  await play("sam", { kind: "game-start", game: "siege" });
  expect(body("sam").needs?.health).toBe(10000);
  expect((await run("sam", { kind: "injure", agree: ["harm"] })).status).toBe("committed");
  expect(body("sam").needs?.injury).toBeDefined();
  expect((await run("doc", { kind: "treat", personaId: "sam" })).status).toBe("refused");
  expect((await run("pat", { kind: "treat", personaId: "sam" })).status).toBe("committed");
  expect(body("sam").needs?.injury).toBeUndefined();
  await play("sam", { kind: "game-invite", gameId: "game-1", personaId: "pat" });
  await play("pat", { kind: "game-join", gameId: "game-1" });
  await advance(1333n);
  expect(body("sam").needs).toMatchObject({ hunger: 0, thirst: 6 });
  expect(body("pat").needs).toMatchObject({ hunger: 6, thirst: 0 });
  expect((await run("pat", { kind: "eat", objectId: "food" })).status).toBe("committed");
  expect(body("pat").tiredUntil).toBe(15000n);
  await advance(2000n);
  expect(body("sam").needs).toMatchObject({ hunger: 0, integratedAt: 2000n });
});

it("relieves one work interval for eating food without losing elapsed rest", async () => {
  const { body, run, advance } = session(true, false, false, { tired: true });
  await advance(1333n);
  expect((await run("pat", { kind: "eat", objectId: "water" })).status).toBe("refused");
  await run("pat", { kind: "drink", objectId: "water" });
  expect(body().tiredUntil).toBe(20000n);
  expect((await run("pat", { kind: "eat", objectId: "food" })).status).toBe("committed");
  expect(body().tiredUntil).toBe(10000n);
});

it("relieves work on consuming food with a tool, once and only for food", async () => {
  const { body, run } = session(true, false, false, { tired: true, tool: true });
  const consume = async (targetId: string) => {
    const action = { toolId: "coat", targetId, use: "consume" };
    const first = await run("pat", action, undefined, "visitor.use");
    return first.refusal?.code === "confirmation-required"
      ? run("pat", action, first.id, "visitor.use")
      : first;
  };
  expect((await consume("water")).refusal).toBeUndefined();
  expect(body().tiredUntil).toBe(20000n);
  expect((await consume("food")).status).toBe("committed");
  expect(body().tiredUntil).toBe(10000n);
  expect((await consume("food")).status).toBe("refused");
  expect(body().tiredUntil).toBe(10000n);
});

it("journals only the caller's current harm choice and replays repeated withdrawal", async () => {
  const action = { kind: "harm-agreement", choice: "including-away" };
  expect((await session().run("pat", action)).refusal?.code).toBe("no-harm");
  const { run, body } = session(true, false, false, { harmSteps: { blow: 1500 } });
  const accepted = await run("pat", action);
  const event = accepted.events[0]!;
  const terms = "e321dbc7af5cdaaedc714b1975b39fdb68557de51e505e6356810c42fab94e19";
  expect(accepted.events).toHaveLength(1);
  expect(event.payload).toEqual({ action, terms });
  expect(withoutBeliefs(event).payload).toEqual({});
  expect(body().harmAgreement).toEqual({
    away: true,
    terms,
    cause: "act-1:event:0",
  });
  expect(body("sam").harmAgreement).toBeUndefined();
  await run("pat", { ...action, choice: "present" });
  expect(body().harmAgreement).toMatchObject({ away: false, cause: "act-2:event:0" });
  for (const name of ["sam", "pat", "pat"]) {
    const withdrawn = await run(name, { ...action, choice: "withdraw" });
    expect(withdrawn.events[0]!.payload).toEqual({
      action: { kind: "harm-agreement", choice: "withdraw" },
    });
    expect(!!body().harmAgreement).toBe(name === "sam");
  }
  await expect(run("pat", { kind: "condition" })).rejects.toThrow("visitor is still busy");
});

it("refuses an unagreed strike, replays a blow and landing and waits for personal fatal care", async () => {
  const { run, body } = session(true, false, false, { harmSteps: { blow: 2500, fall: 7500 } });
  const agree = { kind: "harm-agreement", choice: "present" };
  const strike = () =>
    run(
      "pat",
      { action: { kind: "strike", targetId: "sam", toolId: "coat" } },
      undefined,
      "visitor.use",
    );
  const drop = () =>
    run("pat", { action: { kind: "drop", objectId: "coat" } }, undefined, "visitor.mobility");
  await run("pat", agree);
  await run("sam", agree);
  expect((await strike()).refusal?.code).toBe("no-harm");
  await run("doc", agree);
  const hit = await strike();
  expect(hit.refusal).toBeUndefined();
  expect(body("sam").needs).toMatchObject({
    health: 7500,
    injury: { cause: hit.events[0]!.eventId },
  });
  expect(withoutBeliefs(damageReceipt(hit.events[0]!)).payload).toEqual({});
  expect(
    decodeCanonicalNode((hit.events[0]!.payload as { damage: CanonicalNode }).damage),
  ).toMatchObject({
    harm: {
      changes: [
        {
          kind: "blow",
          from: 10000,
          to: 7500,
          actor: identity("pat"),
          target: identity("sam"),
          objectId: "coat",
        },
      ],
    },
  });
  await run("sam", { ...agree, choice: "withdraw" });
  expect((await drop()).refusal?.code).toBe("no-harm");
  await run("sam", agree);
  const landed = await drop();
  expect(landed.refusal).toBeUndefined();
  expect(body().needs?.health).toBe(2500);
  expect(body("sam").needs).toMatchObject({
    health: 0,
    injury: { cause: landed.events[0]!.eventId },
  });
  const fatal = { kind: "fatal", agree: ["harm", "fatal"] };
  const warned = await run("sam", fatal);
  expect(warned.refusal?.code).toBe("confirmation-required");
  expect(body("sam").needs?.diedBy).toBeUndefined();
  const died = await run("sam", fatal, warned.id);
  expect(body("sam").needs?.diedBy).toBe(died.events[0]!.eventId);
});

it("requires agreement before lifting a support and charges one landing per body", async () => {
  const { run, body } = session(true, false, false, { harmSteps: { blow: 2500, collapse: 1250 } });
  const lift = (confirm?: string) =>
    run("pat", { action: { kind: "pickup", objectId: "post" } }, confirm, "visitor.mobility");
  const agree = { kind: "harm-agreement", choice: "present" };
  await run("pat", agree);
  await run("sam", agree);
  expect((await lift()).refusal).toMatchObject({
    code: "no-harm",
    reason: "Everyone present must agree before a player can be hurt.",
  });
  await run("doc", agree);
  const warned = await lift();
  expect(warned.refusal).toMatchObject({
    code: "confirmation-required",
    reason: "This will bring down panel.",
  });
  for (const name of ["pat", "sam", "doc"]) expect(body(name).needs?.health).toBe(10000);
  const lifted = await lift(warned.id);
  expect(lifted.refusal).toBeUndefined();
  for (const name of ["pat", "sam", "doc"])
    expect(body(name).needs).toMatchObject({
      health: 8750,
      injury: { cause: lifted.events[0]!.eventId },
    });
  expect(lifted.events[1]?.payload).toMatchObject({
    notice: { change: { objectId: "panel", how: "collapse" } },
  });
});

it("replays a scheduled blow only after agreement and stops on withdrawal", async () => {
  const { run, advance, body, uses } = session(true, false, false, {
    round: true,
    harmSteps: { blow: 2500 },
  });
  const choice = { kind: "harm-agreement", choice: "present" };
  await run("doc", choice);
  await run("pat", choice);
  const missed = await advance(100n);
  expect(missed.refusal).toBeUndefined();
  expect(uses()).toBeUndefined();
  const step = (batch: typeof missed) => batch.events.find((e) => e.type === "resident.stepped")!;
  const payload = (batch: typeof missed) =>
    decodeCanonicalNode((step(batch).payload as { kernelEvent: CanonicalNode }).kernelEvent);
  expect(payload(missed)).toMatchObject({
    payload: { refusal: "Everyone present must agree before a player can be hurt." },
  });
  await run("sam", choice);
  const struck = await advance(200n);
  expect(struck.refusal).toBeUndefined();
  expect(uses()).toBe(1);
  const inspected = withoutBeliefs(step(struck));
  expect(
    decodeCanonicalNode((inspected.payload as { kernelEvent: CanonicalNode }).kernelEvent),
  ).toMatchObject({ payload: { actorId: "guard", index: 0, nextAt: 300n } });
  expect(JSON.stringify(inspected.payload)).not.toContain("member-doc");
  expect(body("doc").needs).toMatchObject({
    health: 7500,
    injury: { cause: step(struck).eventId },
  });
  expect(payload(struck)).toMatchObject({
    payload: {
      damage: {
        harm: {
          changes: [
            {
              kind: "blow",
              actor: { objectId: "guard" },
              target: identity("doc"),
              from: 10000,
              to: 7500,
              cause: step(struck).eventId,
            },
          ],
        },
      },
    },
  });
  await run("pat", { ...choice, choice: "withdraw" });
  await advance(300n);
  expect(uses()).toBe(1);
});

it("forms a direct memory for the resident who saw Pat strike them", async () => {
  const { run, resident } = session(true, false, false, {
    harmSteps: { blow: 1500, residents: true },
  });
  for (const player of ["doc", "pat", "sam"])
    await run(player, { kind: "harm-agreement", choice: "present" });
  const hit = await run(
    "pat",
    { action: { kind: "hit", toolId: "coat", targetId: "exposed-weather" } },
    undefined,
    "visitor.use",
  );
  expect(hit.refusal).toBeUndefined();
  expect(resident()).toBe(8500);
  expect(hit.memories).toMatchObject([
    {
      type: "PerceptionRecorded",
      actorId: "exposed-weather",
      payload: { perceived: { actorId: "pat", targetId: "exposed-weather", injury: "blow" } },
    },
    {
      type: "EpisodeRecorded",
      actorId: "exposed-weather",
      payload: { participants: ["pat", "exposed-weather"], sourceEventId: hit.events[0]!.eventId },
    },
  ]);
});

it("does not identify a visitor hidden from the injured resident", async () => {
  const { run, resident } = session(true, false, false, {
    occluded: true,
    harmSteps: { blow: 1500, residents: true },
  });
  for (const player of ["doc", "pat", "sam"])
    await run(player, { kind: "harm-agreement", choice: "present" });
  const hit = await run(
    "pat",
    { action: { kind: "hit", toolId: "coat", targetId: "exposed-weather" } },
    undefined,
    "visitor.use",
  );
  expect(resident()).toBe(8500);
  expect(hit.memories).toEqual([]);
});

it("records the journal cause of a resident blow without players", async () => {
  const { advance, resident } = session(true, false, false, {
    unattended: true,
    round: "resident",
    harmSteps: { blow: 1500, residents: true },
  });
  const hit = await advance(100n);
  expect(resident()).toBe(8500);
  const step = hit.events.find((event) => event.type === "resident.stepped")!;
  expect(
    decodeCanonicalNode((step.payload as { kernelEvent: CanonicalNode }).kernelEvent),
  ).toMatchObject({ payload: { damage: { harm: { changes: [{ cause: step.eventId }] } } } });
});

it("remembers a visible guard who struck a resident during a round", async () => {
  const { run, advance, resident } = session(true, false, false, {
    round: "resident",
    harmSteps: { blow: 1500, residents: true },
  });
  for (const player of ["doc", "pat", "sam"])
    await run(player, { kind: "harm-agreement", choice: "present" });
  const hit = await advance(100n);
  expect(hit.refusal).toBeUndefined();
  expect(resident()).toBe(8500);
  expect(hit.memories).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "EpisodeRecorded",
        actorId: "exposed-weather",
        payload: expect.objectContaining({ participants: ["guard", "exposed-weather"] }),
      }),
    ]),
  );
});

it("refuses a guard's drop atomically and remembers the subsequent agreed landing", async () => {
  const { run, advance, resident, body } = session(true, false, false, {
    round: "drop",
    harmSteps: { blow: 1500, fall: 1200, residents: true },
  });
  const missed = await advance(100n);
  expect(missed.events.some((e) => e.type === "resident.dropped")).toBe(false);
  expect(resident()).toBe(10000);
  for (const player of ["doc", "pat", "sam"])
    await run(player, { kind: "harm-agreement", choice: "present" });
  const landed = await advance(200n);
  expect(landed.refusal).toBeUndefined();
  expect(resident()).toBe(8800);
  expect(body().needs).toMatchObject({
    health: 8800,
    injury: { cause: landed.events.find((e) => e.type === "resident.dropped")!.eventId },
  });
  expect(landed.memories).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "PerceptionRecorded",
        actorId: "exposed-weather",
        payload: expect.objectContaining({
          perceived: expect.objectContaining({ actorId: "guard", injury: "fall" }),
        }),
      }),
    ]),
  );
});

it("a resident remembers who dropped the thing that hurt them", async () => {
  const { run, resident } = session(true, false, false, {
    harmSteps: { blow: 1500, fall: 800, residents: true },
  });
  for (const player of ["doc", "pat", "sam"])
    await run(player, { kind: "harm-agreement", choice: "present" });
  const drop = await run(
    "pat",
    { action: { kind: "drop", objectId: "coat" } },
    undefined,
    "visitor.mobility",
  );
  expect(drop.refusal).toBeUndefined();
  expect(resident()).toBe(9200);
  expect(drop.memories).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        type: "EpisodeRecorded",
        actorId: "exposed-weather",
        payload: expect.objectContaining({
          participants: ["pat", "exposed-weather"],
          sourceEventType: "visitor.mobility",
        }),
      }),
    ]),
  );
});

it("refuses a deep crossing until everyone agrees and applies one step on entry", async () => {
  const { run, body } = session(true, false, false, {
    hazard: "enter",
    harmSteps: { deepWater: 2400 },
  });
  const enter = () => run("doc", { exit: "down" }, undefined, "visitor.move");
  const agree = { kind: "harm-agreement", choice: "present" };
  await run("doc", agree);
  await run("pat", agree);
  expect((await enter()).refusal).toMatchObject({
    code: "no-harm",
    reason: "Everyone present must agree before a player can be hurt.",
  });
  expect(body("doc").spaceId).toBe("zone");
  await run("sam", agree);
  const moved = await enter();
  expect(moved.refusal).toBeUndefined();
  const event = moved.events.find((e) => e.type === "VisitorTransition")!;
  expect(body("doc").needs).toMatchObject({ health: 7600, injury: { cause: event.eventId } });
  expect(body().needs?.health).toBe(10000);
  expect(withoutBeliefs(event).payload).not.toHaveProperty("waterHarm");
  await run("doc", { exit: "up" }, undefined, "visitor.move");
  await run("sam", { kind: "harm-agreement", choice: "withdraw" });
  expect((await enter()).refusal?.code).toBe("no-harm");
});

it("charges the visitor and the resident led into deep water together", async () => {
  const { run, body, resident } = session(true, false, false, {
    hazard: "enter",
    harmSteps: { deepWater: 2400, residents: true },
  });
  for (const name of ["pat", "doc", "sam"])
    await run(name, { kind: "harm-agreement", choice: "present" });
  const moved = await run("pat", { exit: "down" }, undefined, "visitor.move");
  expect(moved.refusal).toBeUndefined();
  expect(body("pat").needs?.health).toBe(7600);
  expect(resident()).toBe(7600);
});

it("charges a rising flood once at its journal event and keeps the victims private", async () => {
  const { run, advance, body } = session(true, false, false, {
    hazard: "rise",
    harmSteps: { deepWater: 3200 },
  });
  for (const who of ["pat", "doc", "sam"])
    await run(who, { kind: "harm-agreement", choice: "present" });
  const flooded = await advance(pack.policy.decisionIntervalMs);
  expect(flooded.refusal).toBeUndefined();
  const event = flooded.events.find((e) => e.type === "elements.changed")!;
  expect(body().needs).toMatchObject({ health: 6800, injury: { cause: event.eventId } });
  expect(JSON.stringify(withoutBeliefs(event).payload)).not.toContain("member-doc");
  expect((await advance(pack.policy.decisionIntervalMs * 2n)).refusal).toBeUndefined();
  // The second interval costs 1500 from urgent thirst alone.
  expect(body("sam").needs?.health).toBe(5300);
  const safe = session(true, false, false, { hazard: "rise", harmSteps: { deepWater: 3200 } });
  const withheld = await safe.advance(pack.policy.decisionIntervalMs);
  expect(withheld.refusal).toBeUndefined();
  const rise = withheld.events.find((e) => e.type === "elements.changed")!;
  expect(
    decodeCanonicalNode((rise.payload as { kernelEvent: CanonicalNode }).kernelEvent),
  ).toMatchObject({
    payload: { refusal: "Everyone present must agree before a player can be hurt." },
  });
  expect(JSON.stringify(withoutBeliefs(rise).payload)).not.toContain("must agree");
  expect(safe.body().needs?.health).toBe(10000);
});

it("withholds a burning support's collapse until agreed and replays its landing", async () => {
  const { run, advance, body } = session(true, false, false, {
    hazard: "burn",
    harmSteps: { collapse: 4000 },
  });
  const denied = await advance(pack.policy.decisionIntervalMs);
  expect(denied.refusal).toBeUndefined();
  expect(denied.events.some((e) => e.type === "structure.damaged")).toBe(false);
  for (const who of ["pat", "doc", "sam"])
    await run(who, { kind: "harm-agreement", choice: "present" });
  const fallen = await advance(pack.policy.decisionIntervalMs * 2n);
  expect(fallen.refusal).toBeUndefined();
  const event = fallen.events.find((e) => e.type === "structure.damaged")!;
  expect(body().needs).toMatchObject({ health: 4500, injury: { cause: event.eventId } });
  expect(
    decodeCanonicalNode((event.payload as { kernelEvent: CanonicalNode }).kernelEvent),
  ).toMatchObject({
    payload: {
      damage: {
        harm: {
          changes: expect.arrayContaining([
            expect.objectContaining({
              kind: "collapse",
              objectId: "panel",
              from: 8500,
              to: 4500,
              cause: event.eventId,
            }),
          ]),
        },
      },
    },
  });
  expect(JSON.stringify(withoutBeliefs(event).payload)).not.toContain("member-doc");
});

it("records a flood against resident wellbeing even without a player clock", async () => {
  const { advance, resident } = session(true, false, false, {
    unattended: true,
    hazard: "rise",
    harmSteps: { deepWater: 2700, residents: true },
  });
  const flooded = await advance(pack.policy.decisionIntervalMs);
  expect(flooded.refusal).toBeUndefined();
  const event = flooded.events.find((e) => e.type === "elements.changed")!;
  expect(resident()).toBe(7300);
  expect(
    decodeCanonicalNode((event.payload as { kernelEvent: CanonicalNode }).kernelEvent),
  ).toMatchObject({
    waterHarm: {
      changes: expect.arrayContaining([
        expect.objectContaining({
          target: { objectId: "exposed-weather" },
          kind: "deepWater",
          from: 10000,
          to: 7300,
          cause: event.eventId,
        }),
      ]),
    },
  });
});

it("compensates denied arrivals and charges imported health only on first entry into deep water", () => {
  const map = {
    ...policy,
    playerNeeds: { harmSteps: { deepWater: 2400 } },
    facts: [{ subject: "zone", fact: "footing", value: "soft" }],
    spaces: [
      { ...policy.spaces[0]!, exits: [{ name: "down", to: "pool" }] },
      { id: "pool", name: "Pool", description: "Pool", exits: [{ name: "up", to: "zone" }] },
    ],
  };
  const player = identity("pat") as VisitorIdentity;
  const local = identity("sam") as VisitorIdentity;
  const room = {
    spaceId: "pool",
    frameId: world.state.spatialFrames[0]!.frameId,
    placeId: "outside",
  };
  const place = (id: string, spaceId: string, deep: boolean) =>
    createWorldState({
      ...world.state,
      place: { placeId: id },
      entities: world.state.entities.map((one) =>
        one.objectId === "exposed-weather"
          ? { ...one, conversationMode: "cognitive" as const }
          : one,
      ),
      elements: initialWorldElements({ entities: [] }, 0n, pack.policy.decisionIntervalMs, [
        {
          spaceId,
          levels: ["Dry", "Deep"],
          level: deep ? 1 : 0,
          phase: 0,
          every: 1,
          deepAt: 1,
          driver: "rise",
        },
      ])!,
    });
  const join = (state: WorldState, who: VisitorIdentity, spaceId: string) =>
    placeBody(state, who, { kind: "joined", spaceId: spaceId as never }, "joined" as never, map);
  const agree = (state: WorldState, who: VisitorIdentity) => {
    const result = chooseHarm(state, map, who, "present", "yes" as never);
    if (!result.ok) throw new Error(result.reason);
    return result.state;
  };
  const run = (state: WorldState, type: string, payload: object, extra: object) => {
    const result = executeWorldKernel({
      ...commandInput({ ...world, state }, type as never, type, payload),
      search: { map },
      ...extra,
    } as unknown as WorldKernelInput);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    return result.result;
  };
  const depart = (deep: boolean) => {
    const source = place("inside", "zone", deep);
    const agreed = agree(join(source, player, "zone"), player).visitors![0]!;
    const body = { ...agreed, needs: { ...agreed.needs!, health: 9100 } };
    const left = run(
      source,
      "place.depart",
      { objectId: "pat", toSpaceId: "pool", reason: "Swim." },
      {
        otherRooms: [room],
        player: {
          body,
          as: { ...player, personaId: "swimmer" },
          memberSpaceId: "pool",
          exit: "down",
        },
      },
    );
    const event = left.events.at(-1)!;
    if (event.type !== "place.departed") throw new Error(event.type);
    if (deep) {
      expect(event.payload.fromDeepWater).toBe(true);
      const payload = { kernelEvent: encodeCanonicalNode(event) };
      const publicEvent = withoutBeliefs({ type: event.type, payload, payloadHash: "private" });
      expect(JSON.stringify(publicEvent.payload)).not.toContain("fromDeepWater");
    }
    return { departureEventId: "left", departedAt: event.simulationTime, departure: event.payload };
  };
  const crossing = depart(false);
  const finish = (state: WorldState, half: "returns" | "arrives") => {
    const body = state.visitors!.find((b) => b.principalId === player.principalId)!;
    const returning = half === "returns";
    expect(body.spaceId).toBe(returning ? "pool" : "zone");
    const transition = witnessedVisit(
      {
        kind: "moved",
        crossing: half,
        exit: crossing.departure.player!.exit,
        fromSpaceId: body.spaceId!,
        spaceId: (returning ? "zone" : "pool") as never,
      },
      state,
      {
        ...body,
        senses: sensesOf(visitorsOf(state), body),
        policy: map,
        perception: { policy: { ...PERCEPTION, actors: ["exposed-weather"] } },
      },
    );
    if (returning) {
      expect(transition.arrivalWay).toBe("down");
      expect(transition.tracks).toEqual([
        { spaceId: "zone", direction: "from", exit: "down", size: "medium" },
      ]);
    }
    const placed = placeBody(state, body, transition, "moved" as never, map);
    return visitorsOf(placed).body(body)!;
  };
  const outside = join(place("outside", "pool", true), local, "pool");
  const answer = { departureEventId: "left" };
  const denied = run(outside, "place.arrive", answer, { crossing });
  expect(denied.events).toMatchObject([
    { type: "place.refused", payload: { check: "harm.consent", fromPlaceId: "inside", ...answer } },
  ]);
  expect(denied.state.visitors).toEqual(outside.visitors);
  const back = run(place("inside", "zone", false), "place.return", answer, {
    crossing: { ...crossing, refusal: { eventId: "denied", check: "harm.consent" } },
  });
  expect(back.events).toMatchObject([{ type: "place.returned" }]);
  expect(back.state.visitors).toMatchObject([{ personaId: "pat", needs: { health: 9100 } }]);
  expect(finish(back.state, "returns")).toMatchObject({
    ...player,
    spaceId: "zone",
    needs: { health: 9100 },
    harmAgreement: { cause: "yes", away: false },
  });
  const ready = agree(outside, local);
  const entered = run(ready, "place.arrive", answer, { crossing });
  const request = fixtureRequest(FIXTURE_SCOPE, "swim", []);
  const bound = bindPhysicalContacts(entered.events, request, 0)!;
  const settled = settlePlayerClock(ready, bound, pack.policy, request, map.playerNeeds, 0)!;
  expect(settled.events).toMatchObject([
    {
      type: "place.arrived",
      waterHarm: {
        changes: [
          {
            target: { personaId: "swimmer" },
            spaceId: "pool",
            from: 9100,
            to: 6700,
            cause: "swim:event:0",
          },
        ],
      },
    },
  ]);
  expect(settled.visitors.find((b) => b.principalId === player.principalId)?.needs?.health).toBe(
    6700,
  );
  const replayed = reduceWorldEvent(ready, settled.events[0]!);
  expect(replayed.visitors).toEqual(settled.visitors);
  const arrived = finish(replayed, "arrives");
  expect(arrived).toMatchObject({
    personaId: "swimmer",
    spaceId: "pool",
    needs: { health: 6700, injury: { cause: "swim:event:0" } },
  });
  expect(arrived.harmAgreement).toBeUndefined();
  const wet = run(place("outside", "pool", true), "place.arrive", answer, {
    crossing: depart(true),
  });
  expect(wet.events[0]?.waterHarm).toBeUndefined();
  expect(wet.state.visitors).toMatchObject([{ personaId: "swimmer", needs: { health: 9100 } }]);
});

it.each(["instant", "timed"] as const)(
  "settles only the agreed loser at a private %s battle ending",
  async (battle) => {
    const { run, body, advance } = session(true, false, false, {
      battle,
      harmSteps: { battles: [{ gameId: "siege", loss: battle === "instant" ? 10000 : 2400 }] },
    });
    const agree = { kind: "harm-agreement", choice: "present" };
    for (const name of ["pat", "sam", "doc"]) await run(name, agree);
    const start = () =>
      run("sam", { action: { kind: "game-start", game: "siege" } }, undefined, "visitor.commons");
    await run("doc", { ...agree, choice: "withdraw" });
    const denied = await start();
    if (battle === "instant") {
      expect(denied.refusal).toMatchObject({
        code: "no-harm",
        reason: "Everyone present must agree before a player can be hurt.",
      });
    } else {
      const withheld = (await advance(100n)).events.at(-1)!;
      expect(withheld.payload).toMatchObject({
        fact: { action: "game-ended" },
        battleHarm: { refusal: "Everyone present must agree before a player can be hurt." },
      });
      expect(withoutBeliefs(withheld).payload).not.toHaveProperty("battleHarm");
    }
    expect(body("sam").needs?.health).toBe(10000);
    await run("doc", agree);
    const played = await start();
    expect(played.refusal).toBeUndefined();
    const event = (battle === "instant" ? played : await advance(200n)).events.at(-1)!;
    const gameId = battle === "instant" ? "game-1" : "game-2";
    const health = battle === "instant" ? 0 : 7600;
    expect(event.payload).toMatchObject({
      fact: { action: "game-ended", gameId },
      battleHarm: {
        changes: [
          {
            cause: event.eventId,
            gameId,
            kind: "battle",
            from: 10000,
            to: health,
            target: identity("sam"),
          },
        ],
      },
    });
    expect(withoutBeliefs(event).payload).not.toHaveProperty("battleHarm");
    expect(body().needs?.health).toBe(10000);
    expect(body("sam").needs).toMatchObject({ health, injury: { cause: event.eventId } });
    expect(body("sam").needs?.diedBy).toBeUndefined();
    if (battle === "timed") {
      const later = await advance(300n);
      for (const event of later.events) expect(event.payload).not.toHaveProperty("battleHarm");
      // COMFORT_SPEC restores 1000 per second. Only that recovery applies over the next 100 ms.
      expect(body("sam").needs?.health).toBe(7700);
      return;
    }
    const warning = await run("sam", { kind: "fatal", agree: ["harm", "fatal"] });
    expect(warning.refusal?.code).toBe("confirmation-required");
  },
);
