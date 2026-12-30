// test-tier: 0
// test-seconds: 0.1
// test-claim: A belief about a deed holds only what sense or testimony gave, keeps its teller from
//   mouth to mouth, and moves regard by the pack's rules and the world's clock; what a doubtful
//   teller added, or a sense could not tell, is never held or said as surely known

import {
  type BeliefRevisedPayload,
  type DeedKind,
  type DeedPolicy,
  decodeBeliefRevised,
  decodeDeedPolicy,
  memorySearchText,
  type ObjectId,
  type RelationshipRevisedPayload,
} from "@clockgrove/contracts";
import { createWorldState, type Owner } from "@clockgrove/domain";
import { describe, expect, it } from "vitest";
import {
  type BeliefHistoryRevision,
  beliefRevisionId,
  consolidationMaintenanceDrafts,
  DEFAULT_BELIEF_POLICY,
  DEFAULT_CONSOLIDATION_POLICY,
  DEFAULT_RELATIONSHIP_POLICY,
  type DoneDeed,
  deedChoices,
  deedIdOf,
  dueWarning,
  hearDeed,
  learnedCognition,
  type ObservedDeed,
  observeDeed,
  type PerceptionSourceEvent,
  perceiveWorldCognition,
  regardFor,
  reviseBelief,
  reviseDeedBelief,
  reviseWorldBeliefs,
  tellOfDeed,
} from "../src/index.js";
import { validateTeachPayload, validateTellPayload } from "../src/world/telling.js";
import { mover, spatialFixture } from "./spatial.scenario.js";

const WEEK = 604_800_000;
/** When a step falls due that no test here reaches. */
const LATE = 86_400_000n;
const scope = { worldId: "world", timelineId: "live" };
const deedId = deedIdOf("world", "event-1");
const policyOf = (more: object = {}): DeedPolicy =>
  decodeDeedPolicy({ type: "clockgrove.deed-policy", schemaVersion: 1, ...more });
const policy = policyOf();
const theft: DoneDeed = { kind: "took", doerId: "ada", ownerId: "keeper", thingId: "jar" };

/** What `ownerActorId` makes of `done` in the hall at time 100, from one perception of it. */
const sensed = (
  done: DoneDeed,
  modality: string,
  detailLevel = "full",
  spaceId = "hall",
  ownerActorId = "smith",
) =>
  observeDeed(
    done,
    "world",
    "hall",
    {
      provenance: { ownerActorId },
      sourceEventId: "event-1",
      sourceRevision: 7,
      detailLevel,
      modality,
      perceived: { simulationTime: 100, spaceId },
    } as never,
    policy,
  );

/** One character's belief about the deed, revised by each thing it learns in turn. */
function mind(owner: string) {
  const history: BeliefHistoryRevision[] = [];
  return {
    learn(observed: ObservedDeed, at = observed.deed.since) {
      const draft = reviseDeedBelief(
        history,
        {
          episodeId: `episode:${owner}-${history.length}`,
          simulationTime: at,
          provenance: {
            sources: [{ kind: "perception", id: `perception:${history.length}`, revision: 1 }],
          },
        } as never,
        owner,
        observed,
        DEFAULT_BELIEF_POLICY,
        scope,
      );
      // Every revision is one the journal would take.
      if (draft !== undefined)
        history.push({ timelineId: "live", payload: decodeBeliefRevised(draft.payload) });
      return draft !== undefined;
    },
    get belief(): BeliefRevisedPayload {
      return history.at(-1)!.payload;
    },
  };
}

/** What `listener`, trusting `speaker` this much, hears when it is told all of `belief`. */
function hears(
  speaker: string,
  listener: string,
  belief: BeliefRevisedPayload,
  at: number,
  trust = 5000,
) {
  const { subjectId, relation, deed } = tellOfDeed(belief, listener);
  return hearDeed(
    { speakerId: speaker, deedId: subjectId, kind: relation as DeedKind, claim: deed! },
    at,
    trust,
    7500,
    belief,
  );
}

describe("perceiving", () => {
  it("believes only what the sense could tell", () => {
    const broke: DoneDeed = { ...theft, kind: "broke" };
    const shoved: DoneDeed = { kind: "shoved", doerId: "ada", ownerId: "smith" };
    const base = { at: 100, atRevision: 7, since: 100 };
    const heard = { ...base, source: "heard" };
    const seen = { ...base, source: "seen" };
    const doer = { personId: "ada", confidence: 9000, source: "seen", since: 100 };
    const afar = { ...heard, heard: { at: "yard", distance: 1, way: "hall" } };
    expect([
      sensed(theft, "sight")?.deed,
      sensed(theft, "sight", "reduced")?.deed,
      sensed(theft, "sight", "none"),
      sensed(theft, "sight", "full", "hall", "ada"),
      sensed(theft, "sound"),
      sensed(broke, "sound")?.deed,
      sensed(broke, "sound", "full", "yard")?.deed,
      sensed(shoved, "sound")?.deed,
      sensed(shoved, "sound", "full", "hall", "keeper")?.deed,
      sensed(shoved, "sound", "full", "yard"),
      sensed(theft, "smell"),
      sensed(broke, "touch"),
    ]).toEqual([
      { ...seen, placeId: "hall", thingId: "jar", ownerId: "keeper", doer },
      { ...seen, placeId: "hall" },
      undefined,
      undefined,
      undefined,
      { ...heard, placeId: "hall" },
      afar,
      { ...heard, placeId: "hall", ownerId: "smith" },
      { ...heard, placeId: "hall" },
      undefined,
      undefined,
      undefined,
    ]);
  });

  const goods = (quantity: number) => ({ resource: { kind: "food", quantity } }) as never;
  const inside = (containerId?: string) =>
    ({
      containment: { kind: "object", capacity: 9, ...(containerId && { containerId }) },
    }) as object;
  const crate = { objectId: "crate", kind: "food", quantity: 2 };
  const purse = { objectId: "purse", kind: "food", quantity: 1 };
  const breaking = { objectId: "jar", disposition: "discard", kind: null, quantityRemoved: 0 };
  const eating = { objectId: "crate", kind: "food", quantity: 1, consumerId: "ada" };
  const offer = {
    ...{ tradeId: "offer", actorId: "keeper", receiveObjectId: "crate", toActorId: "ada" },
    ...{ give: crate, want: purse, deadline: 1n << 40n },
  };
  /** What the smith perceives and believes of Ada's `acts` among the keeper's things. */
  async function watching(
    acts: [type: string, payload: object][],
    {
      modality = "sight",
      access = [] as object[],
      following = 0,
      away = [] as string[],
      more = {},
      property = {},
      owner = { kind: "character", objectId: "keeper" } as object | undefined,
    } = {},
  ) {
    const { partition, attribution: by } = await spatialFixture([
      mover("ada", [0n, 0n], { conversationMode: "cognitive", ...inside() } as never),
      mover("bag", [0n, 0n], inside("ada")),
      mover("crate", [0n, 0n], goods(5)),
      mover("jar", [0n, 0n], inside()),
      mover("keeper", [0n, 0n], { conversationMode: "cognitive" } as never),
      mover("purse", [0n, 0n], goods(5)),
      mover("shelf", [0n, 0n], inside()),
      mover("smith", [0n, 0n]),
    ]);
    const entities = partition.state.entities.map((entity) => ({
      ...entity,
      spaceId: away.includes(entity.objectId) ? "yard" : "hall",
    }));
    const state = createWorldState({
      ...partition.state,
      ...{ entities, trades: [offer], ...more },
    } as never);
    const attribution = { ...by, effectiveActorId: "ada" };
    const events = acts.map(([type, payload], index) => ({
      eventId: `event-${index}`,
      commandId: "command",
      kernelEvent: {
        ...{ tenantId: state.tenantId, worldId: state.worldId, timelineId: state.timelineId },
        ...{ partitionId: state.partitionId, simulationTime: state.simulationTime },
        ...{ attribution, policyVersions: {}, schemaVersion: 1 },
        ...{ type, payload },
      },
    })) as unknown as PerceptionSourceEvent[];
    const { perceptions } = perceiveWorldCognition(
      state,
      events.slice(0, events.length - following),
      {
        ...{ policyVersion: "eyes@1", actors: ["smith"], modality, modalities: {} },
        policy: {
          ...{ version: 3, modalities: [{ modality, range: 1000 }], access, attention: [] },
          ...{ occlusions: [], subscribers: [], viewers: [] },
        },
        deeds: policy,
        ownership: {
          schemaVersion: 1,
          belongings: ["crate", "jar"].map((objectId) => ({
            objectId: objectId as ObjectId,
            owner: owner as Owner,
          })),
          ...property,
        },
      },
      { following: events.slice(events.length - following) },
    );
    const { revisions } = reviseWorldBeliefs(perceptions, {
      ...{ policy: DEFAULT_BELIEF_POLICY, scope, history: [] },
    });
    const doers = revisions.map(({ payload: { deed } }) => deed?.doer?.personId);
    return {
      doers,
      named:
        JSON.stringify(perceptions.map(({ draft }) => draft.payload)).match(
          /"(ada|jar|crate|keeper)"/gu,
        ) ?? [],
      believed: revisions.map(({ payload: { proposition, deed } }) =>
        [proposition.relation, deed?.thingId].join(" "),
      ),
    };
  }

  it("names nobody and nothing a sound or a smell cannot tell, in what it remembers too", async () => {
    expect([
      await watching([["object.retired", breaking]], { modality: "sound" }),
      await watching([["resource.consumed", eating]], { modality: "smell" }),
    ]).toMatchObject([
      { named: [], believed: ["broke "] },
      { named: [], believed: [] },
    ]);
  });

  it("believes nothing of whoever and whatever is in another room", async () => {
    const giving = { kind: "food", quantity: 1, fromObjectId: "purse", toObjectId: "crate" };
    const saw = async (type: string, payload: object, ...away: string[]) => {
      const { believed, doers } = await watching([[type, payload]], { away });
      return [...believed, ...doers].join(" ");
    };
    expect([
      await saw("object.retired", breaking, "ada"),
      // Whose a thing is does not hang on where its owner is.
      await saw("object.retired", breaking, "keeper"),
      await saw("resource.consumed", eating, "crate"),
      await saw("resource.transferred", giving),
      await saw("resource.transferred", giving, "ada"),
      await saw("resource.transferred", giving, "crate"),
    ]).toEqual(["broke jar ", "broke jar ada", "", "gave purse ada", "gave purse ", ""]);
  });

  it("recognizes a resident returning a jar to the keeper's household", async () => {
    const { believed } = await watching(
      [["containment.put", { objectId: "jar", containerId: "shelf" }]],
      {
        property: {
          households: [{ id: "keepers", members: ["keeper"] }],
          belongings: [
            { objectId: "jar", owner: { kind: "character", objectId: "keeper" } },
            { objectId: "shelf", owner: { kind: "household", householdId: "keepers" } },
          ],
        },
      },
    );
    expect(believed).toEqual(["returned jar"]);
  });

  it("tells a taking from setting down, and a trade from helping oneself to what was offered", async () => {
    const put = (containerId: string) => ["containment.put", { objectId: "jar", containerId }];
    const settled = { tradeId: "offer", actorId: "ada", offererActorId: "keeper" };
    const food = { kind: "food", quantity: 2 };
    const trade = [
      ["resource.transferred", { ...food, fromObjectId: "crate", toObjectId: "purse" }],
      [
        "resource.transferred",
        { ...food, quantity: 1, fromObjectId: "purse", toObjectId: "crate" },
      ],
      ["trade.settled", { ...settled, receiveObjectId: "purse" }],
    ];
    const believed = async (acts: unknown[], options = {}) =>
      (await watching(acts as never, options)).believed;
    expect([
      await believed([put("bag")]),
      await believed([put("shelf")]),
      await believed([
        put("bag"),
        ["containment.removed", { objectId: "jar", containerId: "bag" }],
      ]),
      await believed([trade[0]]),
      await believed(trade),
      await believed(trade, { following: 1 }),
      // The shelf is nobody's, but the keeper's jar stands on it.
      await believed([
        put("shelf"),
        ["containment.put", { objectId: "shelf", containerId: "bag" }],
        ["containment.removed", { objectId: "jar", containerId: "shelf" }],
      ]),
    ]).toEqual([["took jar"], [], ["took jar"], ["took crate"], [], [], ["took jar"]]);
  });

  it("tells a part taken, put back or used up from one only divided off where it lies", async () => {
    const some = { kind: "food", quantity: 2, archetypeId: "thing@1" };
    const divided = { ...some, fromObjectId: "crate", objectId: "part" };
    const divide = ["amount.divided", divided];
    const all = { ...some, quantity: 5, fromObjectId: "crate", toObjectId: "purse" };
    const back = ["amount.joined", { ...some, fromObjectId: "part", toObjectId: "crate" }];
    const used = ["purse", "crate"].map((objectId) => ({ ...some, objectId }));
    const made = { ...some, objectId: "pie" };
    const believed = async (...acts: unknown[]) => (await watching(acts as never)).believed;
    expect([
      await believed(divide, back),
      await believed(divide, ["containment.put", { objectId: "part", containerId: "bag" }], back),
      await believed(["amount.joined", all]),
      await believed(["amount.made", { actorId: "ada", recipeId: "pie", times: 1, used, made }]),
    ]).toEqual([[], ["took part", "returned part"], ["took crate"], ["took crate"]]);
  });

  it("sees a carrier take what they were sent for, but nothing in a try that takes nothing", async () => {
    const stop = { spaceId: "hall", frameId: "ground", takesMs: 1n };
    const tries = (result: string, personaId = "guest", owner?: object) => {
      const at = { orderId: "errand", objectId: "ada", spaceId: "hall" };
      const order = {
        ...{ orderId: "errand", personaId, characterId: "ada", carrierId: "ada" },
        ...{ task: { kind: "take", objectId: "jar" }, word: "return", givenAt: 0n },
        ...{ out: [stop], back: [stop], runners: [], stage: "out", reached: 1, nextAt: LATE },
        ...{ carried: [], inside: [] },
      };
      const tried = {
        ...{ ...at, targetId: "jar", result, carrierId: "ada", nextAt: LATE },
        ...(result === "done" && { fetched: "jar" }),
      };
      return watching([["order.tried", tried]], { more: { orders: [order] }, owner });
    };
    expect(await tries("done")).toMatchObject({ believed: ["took jar"], doers: ["ada"] });
    expect(await tries("refused")).toMatchObject({ named: [], believed: [] });
    // What is the sender's own is only fetched.
    const own = { kind: "persona", personaId: "guest" };
    expect((await tries("done", "guest", own)).believed).toEqual([]);
  });

  it("knows who took a thing up with others, and gave it back, but not when its owner was one", async () => {
    const ada = { kind: "character", objectId: "ada" };
    const guest = { kind: "persona", personaId: "guest" };
    const act = async (type: string, ...bearers: object[]) => {
      const lift = { objectId: "jar", people: bearers.length, bearers, asked: [], up: true };
      const payload = { objectId: "jar", bearers, ...(type === "lift.set-down" && { by: ada }) };
      const saw = await watching([[type, payload]], { more: { lifts: [lift] } });
      return [...saw.believed, ...saw.doers];
    };
    expect([
      await act("lift.raised", ada, guest),
      await act("lift.raised", ada, { kind: "character", objectId: "keeper" }),
      await act("lift.set-down", ada, guest),
    ]).toEqual([["took jar", "ada"], [], ["returned jar", "ada"]]);
  });

  it("credits a kindness to the bearer who sets the load down before its owner", async () => {
    const guest = { kind: "persona", personaId: "guest" };
    const bearers = [{ kind: "character", objectId: "ada" }, guest];
    const lift = { objectId: "jar", people: 2, bearers, asked: [], up: true };
    const release = (away: string[], access: object[] = []) =>
      watching([["lift.set-down", { objectId: "jar", bearers, by: guest }]], {
        more: { lifts: [lift] },
        away,
        access,
      });
    expect(await release([])).toMatchObject({ believed: ["returned jar"], doers: ["guest"] });
    expect((await release(["keeper"])).believed).toEqual([]);
    expect((await release([], [{ observerId: "smith", effect: "reduce" }])).doers).toEqual([
      undefined,
    ]);

    const payload = { actorId: "ada", objectId: "jar", spaceId: "hall" };
    const drop = await watching([
      ["resident.took", payload],
      ["resident.dropped", payload],
    ]);
    expect(drop.believed).toEqual(["took jar", "returned jar"]);
    expect(drop.doers).toEqual(["ada", "ada"]);

    const shelved = await watching([
      ["containment.put", { objectId: "jar", containerId: "bag" }],
      [
        "containment.transferred",
        { objectId: "jar", fromContainerId: "bag", toContainerId: "shelf" },
      ],
    ]);
    expect(shelved.believed).toEqual(["took jar", "returned jar"]);
    expect(shelved.doers).toEqual(["ada", "ada"]);
  });

  it("learns of a deed told only from the whole of what was said", async () => {
    const deed = { at: 0, thingId: "jar", doer: { personId: "ada" } };
    const told = { recipientId: "smith", subjectId: deedId, relation: "took", deed };
    const access = [{ observerId: "smith", effect: "reduce" }];
    expect((await watching([["social.told", told]])).believed).toEqual(["took jar"]);
    expect(await watching([["social.told", told]], { access })).toMatchObject({
      ...{ named: [], believed: [] },
    });
  });
});

describe("telling", () => {
  it("passes a deed from mouth to mouth, each keeping its own teller and less sure than the last", () => {
    const [smith, porter, cook] = [mind("smith"), mind("porter"), mind("cook")];
    smith.learn(sensed(theft, "sight")!);
    porter.learn(hears("smith", "porter", smith.belief, 200));
    cook.learn(hears("porter", "cook", porter.belief, 300));
    // 5000 trust in a stranger, of 7500 at most: 3750; then of the porter's own 3750: 1875.
    expect([porter.belief, cook.belief]).toMatchObject(
      [["smith", 3750, 200] as const, ["porter", 1875, 300] as const].map(
        ([tellerId, confidence, since]) => ({
          proposition: { subject: deedId, relation: "took" },
          confidence,
          deed: {
            at: 100,
            placeId: "hall",
            thingId: "jar",
            ownerId: "keeper",
            doer: { personId: "ada", confidence, source: "told", tellerId, since },
            source: "told",
            tellerId,
            since,
          },
        }),
      ),
    );
    // Hearing it back teaches nobody anything.
    expect(smith.learn(hears("porter", "smith", porter.belief, 400))).toBe(false);
  });

  it("joins a sound surely heard to a doer doubtfully told, each with its own source", () => {
    const porter = mind("porter");
    porter.learn(sensed({ ...theft, kind: "broke" }, "sound", "full", "yard", "porter")!);
    const smith = mind("smith");
    smith.learn(sensed({ ...theft, kind: "broke" }, "sight")!);
    porter.learn(hears("smith", "porter", smith.belief, 200));
    expect(porter.belief).toMatchObject({
      revision: 2,
      confidence: 9000,
      deed: {
        placeId: "hall",
        heard: { at: "yard", distance: 1, way: "hall" },
        thingId: "jar",
        source: "heard",
        since: 100,
        doer: { personId: "ada", confidence: 3750, source: "told", tellerId: "smith", since: 200 },
      },
    });
    expect(porter.belief.deed).not.toHaveProperty("tellerId");
  });

  it("holds a trace that tells a height, until a person is known", () => {
    const smith = mind("smith");
    const height = { height: "tall", confidence: 6000, source: "trace", since: 150 } as const;
    smith.learn({
      deedId,
      kind: "forced",
      confidence: 6000,
      deed: { at: 100, placeId: "hall", thingId: "jar", doer: height, source: "trace", since: 150 },
    });
    expect(smith.belief).toMatchObject({ confidence: 6000, deed: { doer: height } });
    const told = { speakerId: "cook", deedId, kind: "forced" as const };
    const claim = { at: 100, doer: { personId: "ada" } };
    smith.learn(hearDeed({ ...told, claim }, 200, 5000, 7500, undefined));
    expect(smith.belief).toMatchObject({
      confidence: 6000,
      deed: { source: "trace", doer: { personId: "ada", confidence: 3750, tellerId: "cook" } },
    });
  });

  it("holds and says what a doubtful teller adds apart from what it heard itself", () => {
    const crash = sensed({ ...theft, kind: "broke" }, "sound")!;
    const word = (claim: object, trust: number, at = 200) =>
      hearDeed(
        { speakerId: "smith", deedId, kind: "broke", claim: { at: 100, ...claim } },
        ...([at, trust, 7500, undefined] as const),
      );
    const porter = mind("porter");
    porter.learn(crash);
    expect(porter.learn(word({ thingId: "jar" }, 0))).toBe(false);
    // Only a height is told, of a deed whose doer was not known at all; then the person.
    expect(porter.learn(word({ doer: { height: "tall" } }, 2000))).toBe(true);
    expect(porter.belief.deed?.doer).toMatchObject({ height: "tall", since: 200 });
    porter.learn(word({ thingId: "jar", doer: { personId: "ada" } }, 5000, 300));
    const said = "told by smith, confidence 3750";
    expect(porter.belief.deed).toMatchObject({ source: "heard", doer: { since: 300 } });
    expect(memorySearchText("belief", porter.belief)).toBe(
      `belief ada broke jar in hall heard; who: ${said}; what: ${said} (active, confidence 9000)`,
    );
    // Repeating it is worth no more than how the porter knows it; a surer word then stands.
    const cook = mind("cook");
    cook.learn(hears("porter", "cook", porter.belief, 400));
    expect(cook.belief).toMatchObject({
      confidence: 3750,
      deed: { details: { thingId: { confidence: 1875 } } },
    });
    cook.learn(word({ placeId: "hall", thingId: "vase" }, 10000, 500));
    expect(cook.belief).toMatchObject({ confidence: 7500, deed: { thingId: "vase" } });
    expect(cook.belief.deed).not.toHaveProperty("details");
  });

  it("says the doer and the thing more surely known than the deed, by the same teller", () => {
    const smith = mind("smith");
    smith.learn(sensed(theft, "sight")!);
    const porter = mind("porter");
    porter.learn(hears("smith", "porter", smith.belief, 200));
    const { doer, ...deed } = porter.belief.deed!;
    const { confidence, source, tellerId, since } = doer!;
    const details = { thingId: { confidence, source, tellerId: tellerId!, since } };
    // Maintenance weakened the deed alone.
    const weakened = {
      ...porter.belief,
      confidence: 3500,
      deed: { ...deed, doer: doer!, details },
    };
    const said = "told by smith, confidence 3750";
    expect(memorySearchText("belief", weakened)).toBe(
      `belief ada took jar of keeper in hall told by smith; who: ${said}; what: ${said} (active, confidence 3500)`,
    );
  });

  it("keeps how it came to know each fact when a doubtful word fills a gap or repeats one", () => {
    const porter = mind("porter");
    porter.learn(sensed({ ...theft, kind: "broke" }, "sound", "full", "hall", "porter")!);
    const word = (speakerId: string, claim: object, trust: number, at: number) =>
      hearDeed(
        { speakerId, deedId, kind: "broke", claim: { at: 100, ...claim } },
        ...([at, trust, 7500, undefined] as const),
      );
    porter.learn(word("smith", { thingId: "jar" }, 5000, 200));
    const jar = { confidence: 3750, source: "told", tellerId: "smith", since: 200 };
    // Repeating the jar beside an owner of its own making gives the jar no more weight.
    const { deed } = tellOfDeed(porter.belief, "cook");
    const retold = hearDeed(
      { speakerId: "porter", deedId, kind: "broke", claim: { ...deed!, ownerId: "keeper" } },
      ...([300, 5000, 7500, porter.belief] as const),
    );
    expect(retold).toMatchObject({
      confidence: 3750,
      deed: { details: { thingId: { confidence: 1875, tellerId: "porter" } } },
    });
    expect(Object.keys(retold.deed.details!)).toEqual(["thingId"]);
    // Only an owner is told, and less surely: the jar stays the smith's word, the hall its own.
    expect(porter.learn(word("cook", { ownerId: "keeper" }, 2500, 400))).toBe(true);
    expect(porter.belief).toMatchObject({ confidence: 9000, deed: { source: "heard" } });
    expect(porter.belief.deed!.details).toEqual({
      thingId: jar,
      ownerId: { confidence: 1875, source: "told", tellerId: "cook", since: 400 },
    });
    // Surer word that it was another thing takes the first thing's owner with it.
    porter.learn(word("baker", { thingId: "vase" }, 10000, 500));
    expect(porter.belief.deed).toMatchObject({ thingId: "vase", placeId: "hall" });
    expect(porter.belief.deed).not.toHaveProperty("ownerId");
  });

  it("credits a sound to the surer of two who tell of it, whoever told it first", () => {
    const [porter, smith, cook] = [mind("porter"), mind("smith"), mind("cook")];
    porter.learn(sensed({ ...theft, kind: "broke" }, "sound", "full", "yard", "porter")!);
    smith.learn(hears("porter", "smith", porter.belief, 200));
    cook.learn(hears("smith", "cook", smith.belief, 300));
    cook.learn(hears("porter", "cook", porter.belief, 400));
    expect(cook.belief).toMatchObject({
      confidence: 3750,
      deed: { heard: { at: "yard" }, source: "told", tellerId: "porter" },
    });
    expect(cook.belief.deed).not.toHaveProperty("details");
    expect(hears("cook", "baker", cook.belief, 500)).toMatchObject({ confidence: 1875 });
    expect(hears("cook", "baker", cook.belief, 500).deed).not.toHaveProperty("details");
    // The weaker account, told again, takes nothing back.
    expect(cook.learn(hears("smith", "cook", smith.belief, 600))).toBe(false);
  });

  it("refuses a telling that is no deed, and a lesson about one", () => {
    const tell = {
      schemaVersion: 1,
      recipientId: "porter",
      subjectId: deedId,
      relation: "took",
      deed: { at: 100, doer: { personId: "ada" } },
    };
    expect(() => validateTellPayload(tell)).not.toThrow();
    const { deed, ...silent } = tell;
    for (const [bad, path] of [
      [{ ...tell, subjectId: "jar" }, "payload.subjectId"],
      [silent, "payload.deed"],
      [{ ...tell, deed: { ...deed, confidence: 9000 } }, "payload.deed"],
      [{ ...tell, deed: { at: 100, doer: {} } }, "payload.deed"],
      [{ ...tell, relation: "shelters" }, "payload.deed"],
    ] as const)
      expect(() => validateTellPayload(bad), JSON.stringify(bad)).toThrow(
        expect.objectContaining({ refusal: expect.objectContaining({ path }) }),
      );
    const lesson = { ...silent, topic: "thieves", learningGoal: "beware", evidence: [] };
    expect(() => validateTeachPayload(lesson)).toThrow(
      expect.objectContaining({
        refusal: expect.objectContaining({ path: "payload.relation" }),
      }),
    );
  });
});

describe("things believed gone", () => {
  const gone = (...beliefs: BeliefRevisedPayload[]) =>
    learnedCognition(beliefs[0]!.provenance.ownerActorId, beliefs, [], DEFAULT_BELIEF_POLICY)
      .contradicted?.length;

  it("follows the order deeds were done in one moment, whoever saw them", () => {
    const outcomes = ["smith", "porter", "cook", "baker", "miller", "piper"].map((owner) =>
      (["took", "returned"] as const).map((last) => {
        const beliefs = (["took", "returned"] as const).map((kind) => {
          const seen = sensed({ ...theft, kind }, "sight", "full", "hall", owner)!;
          const holder = mind(owner);
          const atRevision = kind === last ? 8 : 7;
          holder.learn({
            ...seen,
            deedId: deedIdOf(kind, last),
            deed: { ...seen.deed, atRevision },
          });
          return holder.belief;
        });
        return gone(...beliefs);
      }),
    );
    expect(outcomes).toEqual(outcomes.map(() => [1, 0]));
  });

  /** What smith comes to believe of the jar by the `revision`th event. */
  const learns = (more: object, simulationTime = 200, revision = 9) => {
    const sources = [{ kind: "event" as const, id: "event", revision }];
    return reviseBelief(
      [],
      { episodeId: "episode:later", simulationTime, provenance: { sources } },
      "smith",
      { relation: "relieves-hunger", subject: "jar", evidence: "supports", ...more },
      DEFAULT_BELIEF_POLICY,
      scope,
    )!.payload as unknown as BeliefRevisedPayload;
  };

  /** Where smith may look for the jar, and whether it counts the jar as gone. */
  const looks = (...beliefs: BeliefRevisedPayload[]) => {
    const { whereabouts = [] } = learnedCognition("smith", beliefs, [], DEFAULT_BELIEF_POLICY);
    return [whereabouts.map(({ placeId }) => placeId).sort(), gone(...beliefs)];
  };
  const told = (placeId: string, at: number, revision: number) =>
    learns({ relation: "is-at", placeId, testimonyConfidence: 6000 }, at, revision);

  /** The belief after two days of upkeep. */
  const kept = (belief: BeliefRevisedPayload) => {
    const revisions = [{ eventId: beliefRevisionId(belief.beliefId, "live", 1), payload: belief }];
    for (const day of [1, 2])
      for (const { eventId, payload } of consolidationMaintenanceDrafts({
        ...{ consolidationId: `consolidation:${`${day}`.repeat(64)}`, timelineId: "live" },
        ...{ actorId: "smith", policy: DEFAULT_CONSOLIDATION_POLICY, revisions },
        simulationTime: 200 + day * DEFAULT_CONSOLIDATION_POLICY.decayIntervalMs,
        ...{ episodes: [], inaccessibleEpisodeIds: [] },
      }))
        revisions.push({ eventId, payload: decodeBeliefRevised(payload) });
    return revisions.at(-1)!.payload;
  };

  it("tells what was known before the deed from what was learned since, after upkeep or a meeting", () => {
    const smith = mind("smith");
    smith.learn(sensed(theft, "sight")!);
    // The deed was the seventh event, at 100.
    const places = [told("shelf", 100, 6), told("ada", 100, 7), told("cellar", 200, 9)];
    expect(looks(smith.belief, ...places)).toEqual([["ada", "cellar"], 1]);
    const upheld = places.map(kept);
    expect(upheld[2]).toMatchObject({ status: "weakened", confidence: 4000 });
    expect(looks(smith.belief, ...upheld)).toEqual([["ada", "cellar"], 1]);
    const met = learns({ relation: "is-at", placeId: "cellar" });
    expect(looks(places[0]!, smith.belief, met)).toEqual([["cellar"], 0]);
    // To look and find nothing is not to meet the jar again.
    expect(looks(smith.belief, { ...met, status: "contradicted" })).toEqual([[], 1]);
    // Nor is word of what the jar is good for; to eat from it is.
    const useful = [learns({ testimonyConfidence: 3750 }), learns({})];
    for (const beliefs of [useful, useful.map(kept)])
      expect(beliefs.map((belief) => gone(smith.belief, belief))).toEqual([1, 0]);
  });
});

describe("regard", () => {
  const believing = (kind: DeedKind, confidence = 9000): BeliefRevisedPayload => {
    const smith = mind("smith");
    const observed = sensed({ ...theft, kind }, "sight")!;
    const doer = { ...observed.deed.doer!, confidence };
    smith.learn({ ...observed, confidence, deed: { ...observed.deed, doer } });
    return smith.belief;
  };
  const regard = (beliefs: BeliefRevisedPayload[], at: number, deeds = policy, personId = "ada") =>
    regardFor({
      holderId: "smith",
      personId,
      at,
      beliefs,
      relationships: [],
      deeds,
      policy: DEFAULT_RELATIONSHIP_POLICY,
    });

  it("credits a kindness once at its authored worth as the witness grows surer", () => {
    const worth = { trust: 1200, affection: 600, fadesOverMs: 200 };
    const rules = policyOf({ regard: { gave: worth, returned: worth } });
    for (const kind of ["gave", "returned"] as const) {
      const smith = mind("smith");
      const sight = sensed({ ...theft, kind }, "sight")!;
      const porter = mind("porter");
      porter.learn(sight);
      smith.learn(hears("porter", "smith", porter.belief, 100));
      expect(smith.belief.deed?.doer?.confidence).toBe(3750);
      expect(regard([smith.belief], 100, rules)).toMatchObject({ trust: 6200, affection: 600 });
      const first = smith.belief;
      expect(smith.learn(hears("porter", "smith", porter.belief, 200, 10000))).toBe(true);
      expect(smith.belief.beliefId).toBe(first.beliefId);
      expect(smith.belief.revision).toBe(first.revision + 1);
      expect(smith.belief.deed?.doer?.confidence).toBe(7500);
      expect(regard([smith.belief], 200, rules)).toMatchObject({
        trust: 5600,
        affection: 300,
        kindnesses: [smith.belief],
      });
    }
  });

  it("follows each deed by how sure its holder is of it", () => {
    // Two thirds of 9000 is 6000 and of 3750 is 2500; a kindness gives back a quarter of 9000.
    const cases: [BeliefRevisedPayload[], object][] = [
      [[], { trust: 5000, distrust: 0, response: "welcome" }],
      [[believing("took")], { trust: 0, distrust: 6000, fear: 0, response: "refuse" }],
      [[believing("took", 3750)], { trust: 2500, distrust: 2500, response: "question" }],
      [[believing("shoved")], { distrust: 6000, fear: 6000, response: "avoid" }],
      [[believing("took"), believing("returned")], { distrust: 3750, response: "question" }],
      [[believing("gave")], { trust: 7250, affection: 2250, response: "welcome" }],
    ];
    for (const [beliefs, expected] of cases) expect(regard(beliefs, 100)).toMatchObject(expected);
    expect(regard([believing("took")], 100, policy, "bert")).toMatchObject({ distrust: 0 });
    // What the owner let them do is known and told, and is no wrong.
    const smith = mind("smith");
    smith.learn(sensed({ ...theft, allowed: true }, "sight")!);
    expect(memorySearchText("belief", smith.belief)).toContain("of keeper with leave in hall");
    expect(hears("smith", "porter", smith.belief, 200).deed.allowed).toBe(true);
    expect(regard([smith.belief], 100)).toMatchObject({ distrust: 0, response: "welcome" });
  });

  it("forgives earlier wrongs by deed order, regardless of the order they were told", () => {
    const wrong = believing("shoved");
    const gift = believing("gave");
    const forgiving = policyOf({ encounters: ["forgive"] });
    const later = { ...gift, deed: { ...gift.deed!, atRevision: 8 } };
    expect(regard([later, wrong], 100, forgiving)).toMatchObject({
      response: "welcome",
      trust: 7250,
      fear: 0,
      distrust: 0,
      wrongs: [],
    });
    expect(regard([wrong, gift], 100, forgiving).wrongs).toEqual([wrong]);
    expect(regard([later, wrong], 100).wrongs).toEqual([wrong]);
  });

  it("chooses only declared responses to its own evidence, with no model", () => {
    const saw = mind("smith");
    saw.learn(sensed({ ...theft, ownerId: "smith" }, "sight")!);
    const harm = saw.belief;
    const base = {
      holderId: "smith",
      at: 100,
      beliefs: [harm],
      relationships: [],
      policy: DEFAULT_RELATIONSHIP_POLICY,
      deeds: policy,
      away: new Set<string>(),
      listenerId: "porter",
      quiet: new Set<string>(),
    };
    const none = { guard: false, words: [] };
    expect(deedChoices(base)).toEqual(none);
    for (const encounters of [["tell", "tell"], ["guess"]])
      expect(() => policyOf({ encounters })).toThrow();
    const input = { ...base, deeds: policyOf({ encounters: ["tell", "warn", "guard"] }) };
    const payload = {
      schemaVersion: 1,
      recipientId: "porter",
      subjectId: deedId,
      relation: "took",
      deed: {
        at: 100,
        atRevision: 7,
        placeId: "hall",
        thingId: "jar",
        ownerId: "smith",
        doer: { personId: "ada" },
      },
    };
    expect(deedChoices(input)).toEqual({ guard: true, words: [{ kind: "warn", payload }] });
    expect(deedChoices({ ...base, deeds: policyOf({ encounters: ["tell"] }) })).toEqual({
      guard: false,
      words: [{ kind: "tell", payload }],
    });
    expect(deedChoices({ ...input, quiet: new Set(["ada"]) })).toEqual({ guard: true, words: [] });
    expect(deedChoices({ ...input, holderId: "baker" })).toEqual(none);
    expect(deedChoices({ ...input, beliefs: [{ ...harm, status: "contradicted" }] })).toEqual(none);
    const { doer: _doer, ...unknown } = harm.deed!;
    const guard = { ...input, deeds: policyOf({ encounters: ["guard", "warn"] }) };
    expect(deedChoices({ ...guard, at: 100 + WEEK })).toEqual({ guard: true, words: [] });
    const keeper = mind("keeper");
    keeper.learn(hears("smith", "keeper", harm, 100));
    expect(deedChoices({ ...guard, holderId: "keeper", beliefs: [keeper.belief] })).toEqual(none);
    expect(deedChoices({ ...guard, beliefs: [{ ...harm, deed: unknown }] })).toEqual({
      guard: true,
      words: [],
    });
    expect(
      deedChoices({ ...guard, beliefs: [{ ...harm, deed: { ...unknown, allowed: true } }] }),
    ).toEqual(none);
  });

  it("warns a culprit of another's later wrong, though their own is older and unsaid", () => {
    const wrongBy = (doerId: string, at: number) => {
      const saw = mind("smith");
      const { deedId: _id, ...seen } = sensed({ ...theft, ownerId: "smith", doerId }, "sight")!;
      const deed = { ...seen.deed, at, atRevision: at, since: at };
      saw.learn({ ...seen, deedId: deedIdOf("world", `event-${doerId}`), deed });
      return saw.belief;
    };
    const warned = (listenerId: string) =>
      dueWarning(
        {
          holderId: "smith",
          at: 200,
          beliefs: [wrongBy("bo", 100), wrongBy("ada", 150)],
          relationships: [],
          policy: DEFAULT_RELATIONSHIP_POLICY,
          deeds: policyOf({ encounters: ["warn"] }),
          away: new Set<string>(),
          listenerId,
          quiet: new Set<string>(),
        },
        undefined,
        () => true,
      )?.warned.personaId;
    expect([warned("bo"), warned("ada"), warned("cy")]).toEqual(["ada", "bo", "bo"]);
  });

  it("fetches the friend elsewhere the frightened caller trusts most", () => {
    const edge = (toActorId: string, magnitude: number, fromActorId = "smith") =>
      ({
        fromActorId,
        toActorId,
        magnitude,
        type: "trust",
        simulationTime: 100,
      }) as RelationshipRevisedPayload;
    const input = {
      holderId: "smith",
      at: 100,
      beliefs: [believing("shoved")],
      relationships: [edge("cook", 9000), edge("porter", 6000), edge("baker", 6000)],
      policy: DEFAULT_RELATIONSHIP_POLICY,
      deeds: policyOf({ encounters: ["fetch"] }),
      away: new Set(["porter", "baker"]),
      quiet: new Set<string>(),
    };
    const none = { guard: false, words: [] };
    expect(deedChoices(input)).toEqual({ ...none, fetchId: "baker" });
    const reverse = [edge("smith", 9000, "baker"), edge("smith", 1000, "porter")];
    expect(deedChoices({ ...input, relationships: [...reverse, edge("baker", 4999)] })).toEqual(
      none,
    );
    expect(
      deedChoices({
        ...input,
        relationships: [...reverse, edge("porter", 5000)],
      }),
    ).toEqual({ ...none, fetchId: "porter" });
    const initialTrust = new Map([["smith", new Map([["porter", 7000]])]]);
    expect(
      deedChoices({
        ...input,
        policy: { ...input.policy, initialTrust },
        relationships: [edge("baker", 6000)],
      }),
    ).toEqual({ ...none, fetchId: "porter" });
    expect(deedChoices({ ...input, at: 100 + WEEK })).toEqual(none);
  });

  it("fades by world time however often it is asked, or holds, as the pack says", () => {
    const theftHeld = [believing("took")];
    const at = (time: number, deeds?: DeedPolicy) => regard(theftHeld, 100 + time, deeds).distrust;
    expect([0, WEEK / 2, WEEK / 2, WEEK / 2, WEEK].map((time) => at(time))).toEqual([
      6000, 3000, 3000, 3000, 0,
    ]);
    const grudge = policyOf({ regard: { took: { trust: -10000, fadesOverMs: null } } });
    expect([at(0, grudge), at(52 * WEEK, grudge)]).toEqual([9000, 9000]);
  });
});
