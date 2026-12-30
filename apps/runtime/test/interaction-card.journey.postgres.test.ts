// test-tier: 1
// test-seconds: 2
// test-claim: Explains why Keeper sought shelter from authorized deterministic evidence and
//   receipts every interaction intent
// test-reason: A real-stack journey (native owner, PostgreSQL, HTTP surface): runs after each merge
//   to main.

import { executeWorldCommand } from "@clockgrove/application";
import {
  decodeEcologyObservation,
  decodeEntitySelection,
  decodeGiftReceipt,
  decodeGiftRequest,
  decodeInfluenceReceipt,
  decodeOpaqueId,
  decodePrivacyCeiling,
  decodeRecordedWhy,
  decodeSayReceipt,
  INTERACTION_DISCLOSURES,
  type SceneConnectionAttachment,
} from "@clockgrove/contracts";
import { PostgreSqlWorldCommandJournal } from "@clockgrove/persistence";
import { expect, it } from "vitest";
import {
  applyMigrations,
  withDisposableDatabase,
  // @ts-expect-error -- repository-local JavaScript helper has no declaration file.
} from "../../../scripts/database/lib.mjs";
import { DeterministicTestAuthProvider } from "../local/test-auth.js";
import { PostgreSqlCausalInspector } from "../src/inspector.js";
import { interactionsOf, resourceCommandId } from "../src/interactions.js";
import {
  PostgreSqlEntitySelectionReader,
  PostgreSqlLivingSceneReader,
  PostgreSqlSceneStreamReader,
} from "../src/observation.js";
import { RuntimeWorker } from "../src/worker.js";
import { PostgreSqlCommandOwner } from "../src/world-commands.js";
import { observationAuthenticator } from "./living-hall-fixture.js";
import {
  advanceCommand,
  commandRequest,
  type DatabaseFixture,
  provisionTestWorld,
  testWorld,
  truthOf,
  withClient,
} from "./world-fixture.js";

it(
  "explains why Keeper sought shelter from authorized deterministic evidence and receipts every interaction intent",
  () => cardJourney("fixture/reference"),
  120_000,
);

it("commits a local gift by the donor principal once with a bounded journal identity", () =>
  cardJourney("fixture/reference+local-gift"));

it("gives a declared good and inspects the transfer and holders in the pack’s units", () =>
  cardJourney("fixture/reference+ore-gift"));

it.each(["fixture/reference", "fixture/reference+local-gift"])(
  "refuses the household principal without both local access and donor authority in %s",
  (pack) => cardJourney(pack, "fixture.household"),
);

async function cardJourney(pack: string, principal = "principal-caretaker") {
  await withDisposableDatabase(async (fixture: DatabaseFixture) => {
    await applyMigrations(fixture.tools, fixture.environment);
    const world = await testWorld(pack);
    const provisioned = await provisionTestWorld(fixture, world, principal);
    const { partition, authorization } = provisioned;
    const scope = { ...partition.target, spaceId: partition.route.spaceId };
    const truth = truthOf(fixture);
    const provider = new DeterministicTestAuthProvider(() => 100);
    const identity = { provider: "test-auth", environment: "local", subject: "caretaker" };
    provider.linkAccount(
      identity,
      decodeOpaqueId("identity-caretaker", "ExternalIdentityId"),
      authorization.principalId,
    );
    provider.applyEvent({
      eventId: "caretaker-session",
      revision: 1,
      credential: "caretaker",
      identity,
      expiresAt: 200,
      revoked: false,
    });
    const observe = decodeOpaqueId("runtime:world-observe", "GrantRef");
    const command = decodeOpaqueId("runtime:world-command", "GrantRef");
    let grants = [observe, command];
    let categories = ["public_scene", "conversation"];
    const authenticator = observationAuthenticator(provider, {
      resolveWorld: async (_, requested) => ({
        ...requested,
        principalId: authorization.principalId,
        membershipId: decodeOpaqueId("membership-caretaker", "WorldMembershipId"),
        personaId: decodeOpaqueId("persona-caretaker", "WorldPersonaId"),
        roles: [],
        grants,
        privacyCeiling: decodePrivacyCeiling({ version: 1, allowedCategories: categories }),
      }),
    });
    const run = async (key: string, type: string, payload: unknown) => {
      const { revision } = (
        await new PostgreSqlCommandOwner(client).reader.hydrate(authorization, scope)
      ).document.state;
      // Object and resource commands name the revision they expect; world commands need none.
      const base = advanceCommand(world, key, 0n, type.startsWith("world.") ? null : revision);
      return executeWorldCommand(
        commandRequest(provisioned, { ...base, type, payload } as typeof base),
        {
          journal: new PostgreSqlWorldCommandJournal(client),
          behavior: provisioned.behavior,
        },
      );
    };
    let client!: Parameters<Parameters<typeof withClient>[1]>[0];
    await withClient(fixture.environment, async (connected) => {
      client = connected;
      const owner = new PostgreSqlCommandOwner(client);
      const selected = new PostgreSqlEntitySelectionReader(client);
      const observer = new PostgreSqlLivingSceneReader(owner.reader);
      const worker = new RuntimeWorker(authenticator, {
        getSpace: () => {
          throw new Error("interactions route no space owner");
        },
        inspector: new PostgreSqlCausalInspector(client),
        observation: {
          observe: (target, context) => observer.observe(target, context),
          ecology: (target, context) => observer.ecology(target, context),
          select: (input, context) => selected.select(input, context, 100n),
        },
        worldCommands: {
          prepare: async (input, principalId) => {
            const stored = await owner.stored(input, principalId);
            return { tenantMember: true, ready: true, ...(stored === undefined ? {} : { stored }) };
          },
          submit: (input, context) => owner.submit(input, context),
          deny: (input, principalId, denial) => owner.deny(input, principalId, denial),
          prepareBuilt: (target, principalId, commandId, build, options) =>
            owner.prepareBuilt(target, principalId, commandId, build, options),
        },
      });
      const post = async (endpoint: string, fields: object) => {
        const response = await worker.fetch(
          new Request(`http://local.test/v1/runtime/${endpoint}`, {
            method: "POST",
            headers: { authorization: "Bearer caretaker", "content-type": "application/json" },
            body: JSON.stringify({ version: 1, ...scope, ...fields }),
          }),
        );
        return [response.status, await response.json()] as const;
      };

      const fromObjectId = "fixture.household-water";
      const objectId = "fixture.water-bowl";
      const audience = { kind: "gift", objectId };
      const stock = async () => {
        const { entities } = (await owner.reader.hydrate(authorization, scope)).document.state;
        return [fromObjectId, objectId].map(
          (id) => entities.find((entity) => entity.objectId === id)!.resource!.quantity,
        );
      };
      const ore = pack === "fixture/reference+ore-gift";
      if (ore || pack === "fixture/reference+local-gift" || principal === "fixture.household") {
        const [donor, recipient] = await stock();
        const gift = {
          fromObjectId,
          objectId,
          resourceKind: ore ? "ore" : "water",
          expectedRevision: world.birth.state.revision.toString(),
          intentId: ":".repeat(350),
        };
        const [given, giftBody] = await post("gift", gift);
        if (principal === "fixture.household") {
          expect([given, decodeGiftReceipt(giftBody)]).toMatchObject([
            409,
            { status: "rejected", reason: "precondition-failed at payload.fromObjectId", audience },
          ]);
          expect(await stock()).toEqual([donor, recipient]);
          return;
        }
        expect(given).toBe(200);
        const delivered = decodeGiftReceipt(giftBody);
        expect(delivered).toMatchObject({
          status: "committed",
          intentId: gift.intentId,
          commandId: "gift:sha256-18d411105dfd560f3e35d0daf0aadb3f47903ac3033a166a9a8b048d5b7dc6e8",
          fromObjectId: "fixture.household-water",
          objectId: "fixture.water-bowl",
          attribution: { principalId: authorization.principalId, personaId: "persona-caretaker" },
          audience,
        });
        expect(
          delivered.status === "committed" && delivered.consequences.map((event) => event.type),
        ).toContain("resource.transferred");
        expect(
          await truth(
            `SELECT convert_from(command_bytes, 'UTF8') FROM clockgrove.command_receipts WHERE command_id = '${delivered.commandId}'`,
          ),
        ).toContain('"object.give"');
        expect(() => decodeInfluenceReceipt(giftBody)).toThrow();

        grants = [observe];
        if (ore) {
          const inspect = async (objectId: string) =>
            decodeEntitySelection((await post("entity", { objectId }))[1]).physical.resource;
          const amount = { kind: "ore", quantity: "one", unit: "nugget" };
          expect(await inspect(objectId)).toEqual(amount);
          const ecology = decodeEcologyObservation((await post("ecology", {}))[1]);
          expect(ecology.resources).toContainEqual({ objectId, ...amount });
          expect(await inspect(fromObjectId)).toEqual({
            kind: "ore",
            quantity: "countless",
            unit: "nuggets",
          });
          const why = decodeRecordedWhy(
            (await post("why", { commandId: delivered.commandId, includeResourceCauses: true }))[1],
          );
          expect(why.resourceCauses).toMatchObject([
            { ...amount, cause: "transfer", objectId, fromObjectId },
          ]);
        }
        expect(await post("gift", gift)).toEqual([200, giftBody]);
        expect(await stock()).toEqual([donor! - 1, recipient! + 1]);
        return;
      }

      // Rain falls, Keeper is walked into the porch (which keeps off half the rain), and its next
      // routine decision, due at the end of the day, is recorded.
      const born = world.birth.state.simulationTime;
      const advance = (key: string, targetTime: bigint) =>
        run(key, "world.advance", { schemaVersion: 1, targetTime, maxInputs: 64, maxEvents: 256 });
      const setup = [
        await run("rain", "world.weather.set", { schemaVersion: 2, rainIntensity: 10000 }),
        await advance("first-decision", born + 1n),
        await run("walk", "movement.start", {
          schemaVersion: 1,
          objectId: "fixture.keeper",
          destination: {
            kind: "pose",
            pose: { frameId: "frame-grove", frameVersion: 1, coordinates: [8000n, 8000n] },
          },
          unitsPerSecond: 1000n,
        }),
        await advance("storm-decision", born + world.behavior.policy.decisionIntervalMs),
      ];
      expect(setup.map((result) => result.outcome)).toEqual(Array(4).fill("committed"));

      // The server's own policy evaluation, per reader authority, on the scene stream.
      const scene = (facts: {
        categories: ("public_scene" | "conversation")[];
        command: boolean;
        talkRefused?: true;
      }) =>
        authenticator
          .identify(
            new Request("http://local.test/v1/runtime/scene", {
              method: "POST",
              headers: { authorization: "Bearer caretaker" },
              body: JSON.stringify({ version: 1, ...scope }),
            }),
          )
          .then((identified) =>
            authenticator.authorize(
              identified,
              {
                requestId: "scene-read",
                correlationId: decodeOpaqueId("correlation-scene", "CorrelationId"),
              },
              "runtime:world-observe",
            ),
          )
          .then((context) =>
            new PostgreSqlSceneStreamReader(client).read(
              {
                principalId: authorization.principalId,
                acknowledgedRevision: null,
                connectionVersion: 1,
                audience: {
                  ...scope,
                  privacyClass: "public_scene",
                  interest: { selection: null, conversation: false, operator: false },
                },
              } as SceneConnectionAttachment,
              null,
              context,
              { ...facts, inspect: false },
            ),
          )
          .then(({ projection }) =>
            Object.fromEntries(
              projection.interactions
                .filter(({ entityId }) =>
                  [
                    "fixture.keeper",
                    "fixture.snack-dish",
                    "fixture.den",
                    "fixture.cedar",
                    "fixture.fence-gate",
                  ].includes(entityId),
                )
                .map(({ entityId, mode, actions }) => [entityId, [mode, actions]]),
            ),
          );
      // Talk follows the declared Conversation mode (issue 354), not needs: the cedar declares one.
      // The card's mode is that declared mode (issue 396): Keeper's archetype declares `cognitive`
      // and the cedar's `interpreted`; the undeclared dish and den keep reactive and inspectable.
      expect(await scene({ categories: ["public_scene", "conversation"], command: true })).toEqual({
        "fixture.cedar": [
          "interpreted",
          [
            { kind: "inspect", availability: "enabled" },
            { kind: "history", availability: "enabled" },
            { kind: "talk", availability: "enabled" },
          ],
        ],
        "fixture.den": [
          "inspectable",
          [
            { kind: "inspect", availability: "enabled" },
            { kind: "history", availability: "enabled" },
          ],
        ],
        "fixture.fence-gate": [
          "canonical",
          [
            { kind: "inspect", availability: "enabled" },
            { kind: "history", availability: "enabled" },
            { kind: "why", availability: "enabled" },
          ],
        ],
        "fixture.snack-dish": [
          "reactive",
          [
            { kind: "inspect", availability: "enabled" },
            { kind: "history", availability: "enabled" },
            { kind: "influence", availability: "enabled" },
          ],
        ],
        "fixture.keeper": [
          "cognitive",
          [
            { kind: "inspect", availability: "enabled" },
            { kind: "history", availability: "enabled" },
            { kind: "why", availability: "enabled" },
            { kind: "talk", availability: "enabled" },
          ],
        ],
      });
      // Needs alone no longer make an entity talkable: the same canonical Keeper without its
      // declared Conversation mode keeps Why, loses Talk and discloses today's reactive mode.
      const canonical = (
        await new PostgreSqlCommandOwner(client).reader.hydrate(authorization, scope)
      ).document.state;
      const dead = {
        ...canonical,
        entities: canonical.entities.map((entity) =>
          entity.objectId === "fixture.keeper"
            ? { ...entity, lifecycle: { status: "dead" as const } }
            : entity,
        ),
      };
      const [deadCard] = interactionsOf(dead, new Set(["fixture.keeper"]), {
        talk: true,
        influence: true,
      });
      expect([deadCard?.mode, deadCard?.actions.map((action) => action.kind)]).toEqual([
        "cognitive",
        ["inspect", "history", "why"],
      ]);
      const undeclared = {
        ...canonical,
        entities: canonical.entities.map(({ conversationMode: _, ...entity }) => entity),
      };
      expect(
        interactionsOf(undeclared, new Set(["fixture.keeper"]), { talk: true, influence: true }),
      ).toEqual([
        {
          entityId: "fixture.keeper",
          mode: "reactive",
          actions: [
            { kind: "inspect", availability: "enabled" },
            { kind: "history", availability: "enabled" },
            { kind: "why", availability: "enabled" },
          ],
        },
      ]);
      // Canonical explanations use Why, even when the entity also has actor needs.
      const canonicalVoice = {
        ...canonical,
        entities: canonical.entities.map((entity) =>
          entity.objectId === "fixture.keeper"
            ? { ...entity, conversationMode: "canonical" as const }
            : entity,
        ),
      };
      const [canonicalCard] = interactionsOf(canonicalVoice, new Set(["fixture.keeper"]), {
        talk: true,
        influence: true,
      });
      expect(canonicalCard).toEqual({
        entityId: "fixture.keeper",
        mode: "canonical",
        actions: [
          { kind: "inspect", availability: "enabled" },
          { kind: "history", availability: "enabled" },
          { kind: "why", availability: "enabled" },
        ],
      });
      expect(INTERACTION_DISCLOSURES[canonicalCard?.mode ?? "inspectable"]).toBe(
        "Authorized explanation from world evidence",
      );
      const observerOnly = await scene({ categories: ["public_scene"], command: false });
      expect([
        observerOnly["fixture.keeper"]?.[1]?.[3],
        observerOnly["fixture.snack-dish"]?.[1]?.[2],
      ]).toEqual([
        { kind: "talk", availability: "disabled", reason: "conversation_not_permitted" },
        { kind: "influence", availability: "disabled", reason: "command_grant_required" },
      ]);
      expect(observerOnly["fixture.fence-gate"]).toEqual([
        "canonical",
        [
          { kind: "inspect", availability: "enabled" },
          { kind: "history", availability: "enabled" },
          { kind: "why", availability: "enabled" },
        ],
      ]);
      // A free-text safety rule that refuses this reader's Talk (issue 669) takes Talk off the card.
      const unverified = await scene({
        categories: ["public_scene", "conversation"],
        command: true,
        talkRefused: true,
      });
      expect([
        unverified["fixture.keeper"]?.[1]?.[3],
        unverified["fixture.cedar"]?.[1]?.[2],
      ]).toEqual([
        { kind: "talk", availability: "disabled", reason: "conversation_not_permitted" },
        { kind: "talk", availability: "disabled", reason: "conversation_not_permitted" },
      ]);

      // Exit: Inspect, History and Why explain the shelter-seeking from recorded evidence only.
      const [selectionStatus, selection] = await post("entity", { objectId: "fixture.keeper" });
      expect(selectionStatus).toBe(200);
      const keeper = decodeEntitySelection(selection);
      expect(keeper.physical.conversationMode).toBe("cognitive");
      expect(keeper.grounding).toEqual({
        mode: "reactive",
        groundedRevision: BigInt(keeper.revision),
        citations: [
          {
            kind: "state_fact",
            privacyClass: "public_scene",
            objectId: "fixture.keeper",
            path: "entity",
            revision: BigInt(keeper.revision),
          },
        ],
        uncertainty: "none",
        sessionScope: { scope, sessionId: null },
      });
      for (const field of [
        "mode",
        "groundedRevision",
        "citations",
        "uncertainty",
        "sessionScope",
      ]) {
        const grounding = { ...(selection as { grounding: Record<string, unknown> }).grounding };
        delete grounding[field];
        expect(() => decodeEntitySelection({ ...(selection as object), grounding })).toThrow();
      }
      for (const [objectId, mode] of [
        ["fixture.den", "inspectable"],
        ["fixture.snack-dish", "reactive"],
      ] as const) {
        const selected = decodeEntitySelection((await post("entity", { objectId }))[1]);
        expect(selected.grounding.mode).toBe(mode);
        expect(selected.grounding.citations).toEqual([
          {
            kind: "state_fact",
            privacyClass: "public_scene",
            objectId,
            path: "entity",
            revision: BigInt(selected.revision),
          },
        ]);
      }
      expect(keeper.physical.selectedAction).toEqual({
        kind: "seek-shelter",
        targetObjectId: "fixture.porch",
      });
      const decision = keeper.history.actions.find((action) => action.type === "routine.selected");
      expect(decision?.commandId).toBe("storm-decision");
      expect(decision?.decision).toBe(true);
      // A command Keeper proposed itself (a model rung) is its newer decision even though its
      // payload names only another object; Why opens it, not the older routine selection.
      const own = advanceCommand(
        world,
        "keeper-own",
        0n,
        (await new PostgreSqlCommandOwner(client).reader.hydrate(authorization, scope)).document
          .state.revision,
      );
      expect(
        await executeWorldCommand(
          commandRequest(provisioned, {
            ...own,
            // Like actorOfferCommand's offer (refused by this closed world), the payload names
            // only other objects: the bowl and the household store, never Keeper.
            type: "resource.transfer",
            attribution: { effectiveActorId: "fixture.keeper", causalRootActionId: "action-own" },
            payload: {
              schemaVersion: 1,
              fromObjectId: "fixture.water-bowl",
              toObjectId: "fixture.household-water",
              kind: "water",
              quantity: 1,
            },
          } as typeof own),
          { journal: new PostgreSqlWorldCommandJournal(client), behavior: provisioned.behavior },
        ),
      ).toMatchObject({ value: { status: "committed" } });
      const newest = decodeEntitySelection(
        (await post("entity", { objectId: "fixture.keeper" }))[1],
      ).history.actions.filter((action) => action.decision === true);
      expect(newest[0]?.type).toBe("resource.transferred");
      expect([...new Set(newest.map((action) => action.commandId))].slice(0, 2)).toEqual([
        "keeper-own",
        "storm-decision",
      ]);
      const transcriptBeforeWhy = await truth(
        "SELECT count(*) FROM clockgrove.conversation_messages",
      );
      const [whyStatus, whyBody] = await post("why", { commandId: "storm-decision" });
      expect(whyStatus).toBe(200);
      const why = decodeRecordedWhy(whyBody);
      expect(why.grounding.mode).toBe("canonical");
      expect(why.grounding.sessionScope).toEqual({ scope, sessionId: null });
      expect(await truth("SELECT count(*) FROM clockgrove.conversation_messages")).toBe(
        transcriptBeforeWhy,
      );
      expect(
        why.grounding.citations.map((citation) =>
          citation.kind === "journal_event" ? citation.eventId : null,
        ),
      ).toEqual(
        JSON.parse(
          await truth(
            "SELECT jsonb_agg(event_id ORDER BY partition_sequence)::text FROM clockgrove.events WHERE command_id = 'storm-decision'",
          ),
        ),
      );
      for (const citation of why.grounding.citations) {
        expect(citation.kind).toBe("journal_event");
        expect(citation.privacyClass).toBe("public_scene");
      }
      for (const field of [
        "mode",
        "groundedRevision",
        "citations",
        "uncertainty",
        "sessionScope",
      ]) {
        const grounding = { ...(whyBody as { grounding: Record<string, unknown> }).grounding };
        delete grounding[field];
        expect(() => decodeRecordedWhy({ ...(whyBody as object), grounding })).toThrow();
      }
      const trace = why.traces.drafts.filter((draft) => draft.objectId === "fixture.keeper").at(-1);
      // Rain and wetness against the porch's protection outscore staying; nothing else is perceived.
      // Keeper is already in the porch, so it reaches the wet threshold only at the scheduled decision.
      expect([trace?.simulationTime, trace?.selectedAction]).toEqual([
        "8726400000",
        { kind: "seek-shelter", targetObjectId: "fixture.porch" },
      ]);
      const chosen = trace?.candidates.find((c) => c.action.targetObjectId === "fixture.porch");
      expect([
        chosen?.score,
        Object.fromEntries(chosen?.features.map(({ name, value }) => [name, value]) ?? []),
      ]).toEqual([
        "60000000",
        {
          U: "10000",
          expectation: "0",
          health: "10000",
          hunger: "3800",
          perceived: "10000",
          protection: "5000",
          rain: "9000",
          remembered: "0",
          thirst: "100",
          travelMs: "0",
          uncomfortable: "0",
          wetness: "3000",
        },
      ]);
      expect(
        JSON.stringify(why, (_key, value) =>
          typeof value === "bigint" ? value.toString() : value,
        ),
      ).not.toMatch(/counterfactual|beliefRefs|memoryRefs|privacyCeiling/);
      // The protected decision evidence is audited: the Why read and its parent's link read.
      expect(
        await truth(
          "SELECT string_agg(principal_id || ' ' || reason_code, ',') FROM clockgrove.inspector_accesses",
        ),
      ).toBe(`${authorization.principalId} served,${authorization.principalId} served`);

      const portalId = "fixture.fence-gate";
      const closed = await run("close-gate", "portal.close", { schemaVersion: 1, portalId });
      expect(closed.outcome).toBe("committed");
      const [gateStatus, gateBody] = await post("entity", { objectId: portalId });
      expect(gateStatus).toBe(200);
      const [change] = decodeEntitySelection(gateBody).history.actions;
      expect(change).toMatchObject({ type: "portal.closed", commandId: "close-gate" });
      const [gateWhyStatus, gateWhyBody] = await post("why", { eventId: change?.eventId });
      expect(gateWhyStatus).toBe(200);
      expect(decodeRecordedWhy(gateWhyBody)).toMatchObject({
        commandId: "close-gate",
        grounding: { mode: "canonical" },
      });

      // Influence without a finite donor is refused and records an attributed receipt.
      const before = await truth("SELECT count(*) FROM clockgrove.command_receipts");
      const { revision } = (await owner.reader.hydrate(authorization, scope)).document.state;
      const intent = {
        intentId: "offer-1",
        objectId: "fixture.water-bowl",
        resourceKind: "water",
        expectedRevision: revision.toString(),
      };
      const [offered, offeredBody] = await post("influence", intent);
      const receipt = decodeInfluenceReceipt(offeredBody);
      expect([
        offered,
        receipt.intentId,
        receipt.commandId,
        receipt.objectId,
        receipt.status,
        receipt.attribution,
      ]).toEqual([
        409,
        "offer-1",
        `influence:${authorization.principalId}:offer-1`,
        "fixture.water-bowl",
        "rejected",
        { principalId: authorization.principalId, personaId: "persona-caretaker" },
      ]);
      expect(receipt.audience).toEqual({ kind: "influence", objectId: "fixture.water-bowl" });
      expect(receipt.status === "rejected" && receipt.reason).toBe(
        "precondition-failed at payload.quantity",
      );
      expect(
        await truth(
          `SELECT count(*) FROM clockgrove.events WHERE command_id = '${receipt.commandId}'`,
        ),
      ).toBe("0");
      // A retried intent replays its stored receipt; another proposal under its ID is a reuse.
      expect(await post("influence", intent)).toEqual([409, offeredBody]);
      expect(await post("influence", { ...intent, resourceKind: "food" })).toEqual([
        409,
        { error: "command_id_reused" },
      ]);
      expect(
        await truth(
          `SELECT status || ' ' || (attribution->>'personaId') || ' ' || (attribution->>'effectiveActorId') FROM clockgrove.command_receipts WHERE command_id = '${receipt.commandId}'`,
        ),
      ).toBe(`rejected persona-caretaker ${authorization.principalId}`);
      // Without the command grant the intent is rejected, and the rejection is a recorded receipt.
      grants = [observe];
      const [rejected, rejectedBody] = await post("influence", { ...intent, intentId: "offer-2" });
      expect([rejected, decodeInfluenceReceipt(rejectedBody).status]).toEqual([403, "rejected"]);
      expect(await truth("SELECT count(*) FROM clockgrove.command_receipts")).toBe(
        String(Number(before) + 2),
      );

      // Public Say is explicit and scripted; private Talk lives in conversation sessions, which
      // fail closed without an artifact keyring and need the conversation category.
      const say = { messageId: "say-1", actorId: "fixture.keeper", text: "Stay dry, Keeper." };
      const [sayStatus, sayBody] = await post("say", say);
      const spoken = decodeSayReceipt(sayBody);
      expect([sayStatus, spoken.speech.speakerId, spoken.speech.text, spoken.attribution]).toEqual([
        200,
        "fixture.keeper",
        "Chitters aloud (scripted fixture line).",
        { principalId: authorization.principalId, personaId: "persona-caretaker" },
      ]);
      expect(JSON.stringify(spoken)).not.toContain("Stay dry");
      // Only a projected actor is addressed: not a resource, nor an unknown ID.
      expect(await post("say", { ...say, actorId: "fixture.water-bowl" })).toEqual([
        409,
        { error: "talk_unavailable" },
      ]);
      expect(await post("say", { ...say, actorId: "fixture.nobody" })).toEqual([
        409,
        { error: "selection_unavailable" },
      ]);
      const open = { actorId: "fixture.keeper" };
      expect(await post("conversations/create", open)).toEqual([
        503,
        { error: "conversation_unavailable" },
      ]);
      categories = ["public_scene"];
      expect(await post("conversations/create", open)).toEqual([
        403,
        { error: "authorization_refused" },
      ]);
      expect(await truth("SELECT count(*) FROM clockgrove.command_receipts")).toBe(
        String(Number(before) + 2),
      );
      expect(await truth("SELECT count(*) FROM clockgrove.conversation_messages")).toBe(
        transcriptBeforeWhy,
      );

      // A scheduled household route gives the Caretaker no authority over its store.
      const gift = { ...intent, fromObjectId: "fixture.household-water" };

      const idFor = (principal: string, intentId: string) =>
        resourceCommandId(
          {
            kind: "gift",
            request: decodeGiftRequest({ version: 1, ...scope, ...gift, intentId }),
          },
          decodeOpaqueId(principal, "PrincipalId"),
        );
      expect([idFor("a:b", "c"), idFor("a", "b:c"), idFor("a%3Ab", "c")]).toEqual([
        "gift:a%3Ab:c",
        "gift:a:b%3Ac",
        "gift:a%253Ab:c",
      ]);
      const missing = { ...gift, intentId: "denied", spaceId: "missing-space" };
      const unknownDenial = await post("gift", missing);
      const [denied, denial] = await post("gift", { ...gift, intentId: "denied" });
      expect(denied).toBe(403);
      expect(unknownDenial).toEqual([denied, denial]);
      expect(decodeGiftReceipt(denial)).toMatchObject({ status: "rejected", audience });
      const changed = { ...gift, intentId: "denied", expectedRevision: (revision + 1n).toString() };
      expect(await post("gift", changed)).toEqual(unknownDenial);
      expect(await post("gift", { ...changed, spaceId: "missing-space" })).toEqual(unknownDenial);
      grants = [observe, command];
      expect(await post("gift", changed)).toEqual([409, { error: "command_id_reused" }]);
      expect(await post("gift", intent)).toEqual([400, { error: "invalid_world_command" }]);
      expect(await post("influence", gift)).toEqual([400, { error: "invalid_world_command" }]);
      const [donor, recipient] = await stock();
      expect(await post("gift", { ...missing, intentId: "authorized" })).toEqual([
        404,
        { error: "space_not_found" },
      ]);
      const [refused, reverse] = await post("gift", {
        ...gift,
        intentId: "reverse",
        fromObjectId: gift.objectId,
        objectId: gift.fromObjectId,
      });
      expect([refused, decodeGiftReceipt(reverse)]).toMatchObject([
        409,
        {
          status: "rejected",
          reason: "precondition-failed at payload.toObjectId",
          audience: { kind: "gift", objectId: gift.fromObjectId },
        },
      ]);
      const [unauthorized, giftRejection] = await post("gift", gift);
      expect([unauthorized, decodeGiftReceipt(giftRejection)]).toMatchObject([
        409,
        { status: "rejected", reason: "precondition-failed at payload.fromObjectId", audience },
      ]);
      expect(await stock()).toEqual([donor, recipient]);
      expect(() => decodeGiftReceipt(offeredBody)).toThrow();
    });
  });
}
