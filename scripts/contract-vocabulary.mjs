// The browser-protocol vocabulary pin.
// The shared contract shapes, closed vocabularies and scene-vocabulary digest are the engine's own
// public surface, so `pnpm check` holds them whatever client reads them.

import ts from "typescript";
import { parseSource } from "./boundary-run.mjs";
import {
  contractSources,
  reviewedVocabularyDigest,
  SCENE_SPEC,
  successorVocabularyDigest,
} from "./contract-drift.mjs";

// The successor scene vocabulary (`successorVocabularyDigest`) must match the base commit's: a
// deliberate change is reviewed in the scene protocol specification, which the same change edits.
/** Closed field AND type allowlist: adding an alias, index signature or inheritance fails. */
export function assertProjectionContracts(sources, pinnedVocabularyDigest) {
  for (const [name, source] of Object.entries(sources)) {
    // No augmentation or namespace merges fields into a contract from outside its declaration.
    const file = parseSource(`packages/contracts/src/${name}`, source);
    if (file.statements.some((node) => ts.isModuleDeclaration(node)))
      throw new Error(`${name}: contract module augmentation or namespace forbidden`);
  }
  const digest = successorVocabularyDigest(sources);
  if (digest !== pinnedVocabularyDigest)
    throw new Error(
      `successor scene vocabulary changed: digest ${digest}; describe the change in ${SCENE_SPEC}, where it is reviewed`,
    );
  const ast = parseSource(
    "packages/contracts/src/browser-protocol.ts",
    sources["browser-protocol.ts"] ?? "",
  );
  const shapes = {
    BrowserScope: {
      tenantId: "TenantId",
      worldId: "WorldId",
      timelineId: "TimelineId",
      spaceId: "SpaceId",
    },
    ObservationRequest: { version: "1" },
    WorldDirectoryRequest: { version: "1" },
    WorldDirectoryEntry: { worldLabel: "string", spaceLabel: "string" },
    WorldDirectory: { version: "1", entries: "readonly WorldDirectoryEntry[]" },
    WorldClock: {
      simulationTime: "string",
      runState: '"running" | "paused"',
      speed: "number",
      "placeSpeedPercent?": "number",
      dayLengthMs: "string | null",
      day: "string | null",
      timeOfDayMs: "string | null",
    },
    WorldFeedItem: {
      category: "WorldFeedCategory",
      objectId: "ObjectId | null",
    },
    WorldStatus: {
      version: "1",
      privacyClass: '"public_scene"',
      revision: "string",
      clock: "WorldClock",
      feed: "readonly WorldFeedItem[]",
      "mode?": "WorldModeState",
    },
    WorldModeState: { mode: "WorldMode", reason: "string | null" },
    LivingEnvironment: {
      phase: "string",
      lightBand: "string",
      temperatureBand: "string",
      dayLengthMs: "string",
      timeOfDayMs: "string",
    },
    LivingWeather: { rainIntensity: "number", "environment?": "LivingEnvironment" },
    LivingUnit: { name: "string", fractionalDigits: "number" },
    LivingAxis: { name: "string", positiveDirection: "string" },
    LivingAxes: { axes: "readonly LivingAxis[]" },
    LivingGravity: { kind: '"constant-vector"', vector: "readonly string[]" },
    LivingTransform: {
      version: "number",
      translation: "readonly string[]",
      basis: "readonly (readonly string[])[]",
    },
    LivingSpatialFrame: {
      frameId: "SpatialFrameId",
      version: "number",
      dimensions: "2 | 3",
      unit: "LivingUnit",
      axes: "LivingAxes",
      origin: "readonly string[]",
      gravity: "LivingGravity",
      "parentFrameId?": "SpatialFrameId",
      "parentTransform?": "LivingTransform",
    },
    LivingPose: {
      frameId: "SpatialFrameId",
      frameVersion: "number",
      coordinates: "readonly string[]",
    },
    PlaceholderPresentation: { kind: '"placeholder"', label: "string" },
    LivingEntity: {
      objectId: "ObjectId",
      archetypeId: "string",
      pose: "LivingPose",
      "physics?":
        '{ readonly movable: boolean; readonly mass: number; readonly material: string; readonly shape: "box" | "sphere" | "capsule"; readonly breakable: boolean; readonly friction: number; readonly restitution: number; }',
      presentation: "PlaceholderPresentation",
    },
    LivingScene: {
      version: "1",
      privacyClass: '"public_scene"',
      revision: "string",
      simulationTime: "string",
      weather: "LivingWeather",
      frames: "readonly LivingSpatialFrame[]",
      entities: "readonly LivingEntity[]",
    },
    SelectionCursor: { observedRevision: "string", beforeSequence: "string" },
    EntitySelectionRequest: {
      version: "1",
      objectId: "ObjectId",
      "cursor?": "SelectionCursor",
    },
    SelectionNeeds: {
      hunger: "number",
      wetness: "number",
      integratedAt: "string",
      hungerRemainder: "string",
      wetnessRemainder: "string",
    },
    SelectionWellbeing: {
      thirst: "number",
      health: "number",
      comfort: '"comfortable" | "uncomfortable"',
      integratedAt: "string",
      thirstRemainder: "string",
      healthRemainder: "string",
    },
    SelectionPlant: {
      stage: "number",
      growingMs: "string",
      wetness: "number",
      wetnessRemainder: "string",
      integratedAt: "string",
    },
    SelectionValues: {
      needs: "SelectionNeeds | null",
      wellbeing: "SelectionWellbeing | null",
      plant: "SelectionPlant | null",
    },
    SelectionResource: { kind: "string", quantity: "number | string", "unit?": "string" },
    SelectionShelter: { rainProtection: "number" },
    SelectionAction: {
      kind: "(typeof SELECTION_ACTIONS)[number]",
      targetObjectId: "ObjectId | null",
    },
    SelectionPhysical: {
      resource: "SelectionResource | null",
      shelter: "SelectionShelter | null",
      locationId: "ObjectId | null",
      selectedAction: "SelectionAction | null",
      lifecycle: '"active" | "retired" | "dead" | null',
      "conversationMode?": "VoiceMode",
    },
    SelectionCurrentWellbeing: {
      thirst: "number",
      health: "number",
      thirstRemainder: "string",
      healthRemainder: "string",
    },
    SelectionCurrentPlant: {
      growingMs: "string",
      wetness: "number",
      wetnessRemainder: "string",
    },
    SelectionDerived: {
      needs: "SelectionNeeds | null",
      wellbeing: "SelectionCurrentWellbeing | null",
      plant: "SelectionCurrentPlant | null",
      canonical: "false",
      simulationTime: "string",
    },
    PublicActionSummary: {
      eventId: "EventId",
      actionId: "ActionId",
      commandId: "CommandId",
      type: "string",
      partitionSequence: "string",
      simulationTime: "string",
      recordedAt: "string",
      "decision?": "true",
    },
    SelectionHistory: {
      observedRevision: "string",
      actions: "readonly PublicActionSummary[]",
      beforeSequence: "string | null",
    },
    EntitySelection: {
      grounding: "AnswerGrounding",
      version: "1",
      privacyClass: '"public_scene"',
      objectId: "ObjectId",
      evidence: "typeof SELECTION_EVIDENCE",
      revision: "string",
      simulationTime: "string",
      entity: "LivingEntity",
      physical: "SelectionPhysical",
      derived: "SelectionDerived",
      history: "SelectionHistory",
    },
    PublicRoutineFeature: { name: "PublicRoutineFeatureName", value: "string" },
    PublicRoutineCandidate: {
      action: "SelectionAction",
      features: "readonly PublicRoutineFeature[]",
      score: "string",
      excludedReason: "PublicRoutineExclusion | null",
    },
    PublicDecisionTrace: {
      draftIndex: "number",
      schemaVersion: "1",
      objectId: "ObjectId",
      inputRevision: "string",
      simulationTime: "string",
      policyVersion: "string",
      selectionTier: '"reflex" | "utility" | "policy"',
      candidates: "readonly PublicRoutineCandidate[]",
      selectedAction: "SelectionAction",
    },
    PublicDecisionEvidence: {
      status: '"available" | "unavailable" | "redacted"',
      drafts: "readonly PublicDecisionTrace[]",
    },
    PublicCausalLinks: {
      parents: "readonly CommandId[]",
      children: "readonly CommandId[]",
    },
    PublicPerceivedCause: { eventId: "EventId", commandId: "CommandId" },
    PublicScheduledAction: {
      scheduleId: "string",
      idempotencyKey: "string",
      kind: "string",
      dueAt: "string",
      status: '"pending" | "done"',
      scheduledBy: "CommandId",
      completedBy: "CommandId | null",
    },
    PublicResourceCause: {
      eventId: "EventId",
      simulationTime: "string",
      cause: '"rain" | "growth" | "transfer" | "boundary-exchange" | "purchase" | "refund"',
      kind: "string",
      quantity: "number | string",
      "unit?": "string",
      objectId: "ObjectId",
      "fromObjectId?": "ObjectId",
      "processId?": "string",
      "boundaryId?": "string",
      "boundaryName?": "string",
      "actorId?": "ObjectId",
      "direction?": '"import" | "export"',
    },
    RecordedCounterfactualWhy: {
      previewTimelineId: "TimelineId",
      evaluator: '"bounded-compiled-policy" | "clockgrove.routine-utility"',
      "draftIndex?": "number",
      selection: '"changed" | "unchanged"',
      actual:
        '{ readonly label: "actual"; readonly outcome: PolicyWhyOutcome; readonly resultHash: string; }',
      hypothetical:
        '{ readonly label: "hypothetical"; readonly outcome: PolicyWhyOutcome; readonly resultHash: string; }',
    },
    PublicVisitorUse: {
      "confirmed?": "true",
      eventId: "EventId",
      use: '"strike" | "open" | "pry" | "consume"',
      toolId: "ObjectId",
      targetId: "ObjectId",
    },
    OpeningCause: {
      eventId: "EventId",
      type: "string",
      simulationTime: "string",
      call: "number",
      "actor?": "string",
      "target?": "string",
      "root?": "string",
      "rule?":
        "{ readonly id: string; readonly commandId: string; readonly trigger: string; readonly key: string; readonly source?: EventId; }",
    },
    RecordedWhyBase: {
      grounding: "AnswerGrounding",
      version: "1",
      evidence: "typeof RECORDED_WHY_EVIDENCE",
      entry: "PublicCausalEntry",
      commandId: "CommandId",
      actionId: "ActionId | null",
      "channel?": "string",
      receiptStatus: '"pending" | "committed" | "rejected" | "failed"',
      traces: "PublicDecisionEvidence",
      "resourceCauses?": "readonly PublicResourceCause[]",
      "visitorUse?": "PublicVisitorUse",
      "visitorReferee?": "PublicVisitorReferee",
      "orderSteps?": "readonly PublicOrderStep[]",
      schedules: "readonly PublicScheduledAction[]",
      links: "PublicCausalLinks",
      "perceivedCause?": "PublicPerceivedCause",
      "takenBack?": "true",
    },
    SceneEntity: { id: "string", label: "string", description: "string" },
    DiagnosticSceneProjection: {
      version: "1",
      privacyClass: '"public_scene"',
      revision: "number",
      title: "string",
      entities: "readonly SceneEntity[]",
    },
    ProjectionConnect: {
      version: "1",
      type: '"connect"',
      correlationId: "CorrelationId",
      resumeRevision: "number | null",
    },
  };
  const literals = {
    WorldMode: ["active", "restricted", "read_only", "paused"],
    PublicRoutineFeatureName: [
      "hunger",
      "wetness",
      "rain",
      "protection",
      "thirst",
      "health",
      "uncomfortable",
      "U",
      "travelMs",
      "perceived",
      "remembered",
      "expectation",
      "freshness",
    ],
    PublicRoutineExclusion: [
      "outside-current-space-or-frame",
      "no-rain-protection",
      "not-perceived",
      "believed-unavailable",
      "unavailable",
      "anothers",
      "unreachable",
    ],
    WorldFeedCategory: [
      "weather",
      "routine",
      "wellbeing",
      "growth",
      "movement",
      "portal",
      "resource",
      "lifecycle",
      "object",
    ],
  };
  // Closed entry unions: each alias's exact text, whitespace-normalized.
  const aliases = {
    PublicVisitorReferee:
      '{ readonly eventId: EventId; readonly reason: string; readonly disclosure: { readonly voiceMode: "interpreted"; readonly text: "AI decision" } } & ( | { readonly changed: false; readonly code?: (typeof refereeRefusalCodes)[number] } | { readonly changed: true; readonly reason: typeof discoveryReason; readonly mark?: never; readonly confirmed?: never } | { readonly changed: true; readonly mark: 1 | 2 | 3; readonly confirmed?: true } | { readonly changed: true; readonly mark?: never; readonly lost: { readonly kind: string; readonly quantity: number }; readonly confirmed?: true } )',
    RecordedWhy:
      'RecordedWhyBase & ( | { readonly privacyClass: "public_scene"; readonly counterfactual?: never } | { readonly privacyClass: "operator_evidence"; readonly opening: readonly OpeningCause[]; readonly counterfactual?: never } | { readonly privacyClass: "private_cognition"; readonly counterfactual: RecordedCounterfactualWhy } )',
    PolicyWhyOutcome: "(typeof POLICY_WHY_OUTCOMES)[number]",
    RecordedWhyEntry:
      "| { readonly commandId: CommandId } | { readonly eventId: EventId } | { readonly scheduleId: string; readonly idempotencyKey: string }",
    RecordedWhyRequest:
      "BrowserScope & { readonly version: 1; readonly includeResourceCauses?: true; readonly counterfactualPreviewTimelineId?: TimelineId } & RecordedWhyEntry",
    PublicCausalEntry:
      '| { readonly kind: "command" } | { readonly kind: "event"; readonly eventId: EventId } | { readonly kind: "scheduled-action"; readonly scheduleId: string; readonly idempotencyKey: string }',
  };
  aliases.WorldReadiness =
    '| { readonly version: 1; readonly readiness: "ready" } | { readonly error: "world_not_ready"; readonly readiness: "provisioning" | "failed" }';
  for (const [name, expected] of Object.entries(aliases)) {
    const alias = ast.statements.find(
      (node) => ts.isTypeAliasDeclaration(node) && node.name.text === name,
    );
    const text = alias?.type.getText(ast).replace(/\s+/gu, " ").replaceAll("; }", " }").trim();
    if (text !== expected) throw new Error(`${name}: public vocabulary changed`);
  }
  for (const [name, expected] of Object.entries(literals)) {
    const alias = ast.statements.find(
      (node) => ts.isTypeAliasDeclaration(node) && node.name.text === name,
    );
    if (!alias || !ts.isUnionTypeNode(alias.type))
      throw new Error(`${name}: missing closed vocabulary`);
    const actual = alias.type.types.map((type) => {
      if (!ts.isLiteralTypeNode(type) || !ts.isStringLiteral(type.literal))
        throw new Error(`${name}: arbitrary public vocabulary`);
      return type.literal.text;
    });
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      throw new Error(`${name}: public vocabulary changed`);
  }
  const tuples = {
    SELECTION_ACTIONS: [
      '"stay"',
      '"seek-food"',
      '"seek-shelter"',
      '"seek-water"',
      '"rest"',
      '"groom"',
      '"play"',
      '"investigate"',
      '"leave-den"',
      '"return-den"',
      '"look-for"',
      '"take-thing"',
      '"put-thing"',
      '"clear-plot"',
      '"draw-water"',
      '"harvest-plot"',
      '"plant-plot"',
      '"store-food"',
      '"trade"',
      '"water-plot"',
    ],
    POLICY_WHY_OUTCOMES: ["...SELECTION_ACTIONS", '"abstained"', '"invalidated"'],
  };
  for (const [name, expected] of Object.entries(tuples)) {
    const declaration = ast.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => [...statement.declarationList.declarations])
      .find((item) => item.name.getText(ast) === name);
    const init = declaration?.initializer;
    if (
      !init ||
      !ts.isAsExpression(init) ||
      init.type.getText(ast) !== "const" ||
      !ts.isArrayLiteralExpression(init.expression) ||
      JSON.stringify(init.expression.elements.map((item) => item.getText(ast))) !==
        JSON.stringify(expected)
    )
      throw new Error(`${name}: public vocabulary changed`);
  }
  const seen = new Set();
  for (const node of ast.statements) {
    if (!ts.isInterfaceDeclaration(node) || !(node.name.text in shapes)) continue;
    const name = node.name.text;
    seen.add(name);
    const expected = shapes[name];
    const heritage = node.heritageClauses?.map((clause) => clause.getText(ast)).join(" ") ?? "";
    if (
      heritage !==
      ([
        "DiagnosticSceneProjection",
        "ProjectionConnect",
        "ObservationRequest",
        "WorldDirectoryEntry",
        "WorldStatus",
        "LivingScene",
        "EntitySelectionRequest",
        "EntitySelection",
        "RecordedWhyBase",
      ].includes(name)
        ? "extends BrowserScope"
        : ["SelectionPhysical"].includes(name)
          ? "extends SelectionValues"
          : name === "WorldFeedItem"
            ? "extends FeedSummary"
            : "")
    )
      throw new Error(`${name}: forbidden projection inheritance`);
    const actual = {};
    for (const member of node.members) {
      if (!ts.isPropertySignature(member) || !member.name || !member.type)
        throw new Error(`${name}: projection must have exact required fields`);
      actual[`${member.name.getText(ast)}${member.questionToken ? "?" : ""}`] = member.type
        .getText(ast)
        .replace(/\s+/gu, " ");
    }
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      throw new Error(`${name}: shared projection field/type exclusion violated`);
  }
  if (seen.size !== Object.keys(shapes).length)
    throw new Error("missing closed projection contract");
  // Message envelopes may only reference the closed scene vocabulary and scope.
  const message = ast.statements.find(
    (node) => ts.isTypeAliasDeclaration(node) && node.name.text === "ProjectionMessage",
  );
  if (!message || !ts.isUnionTypeNode(message.type)) throw new Error("missing projection envelope");
  const allowedTypes = new Set([
    "1",
    '"snapshot"',
    '"patch"',
    '"unavailable"',
    "CorrelationId",
    "DiagnosticSceneProjection",
    "BrowserScope",
    "number",
    "readonly SceneEntity[]",
  ]);
  for (const variant of message.type.types) {
    if (!ts.isTypeLiteralNode(variant)) throw new Error("projection envelope must be closed");
    for (const member of variant.members) {
      if (
        !ts.isPropertySignature(member) ||
        !member.type ||
        !allowedTypes.has(member.type.getText(ast))
      )
        throw new Error("private or arbitrary projection envelope type");
      if (
        !new Set([
          "version",
          "type",
          "correlationId",
          "scene",
          "scope",
          "fromRevision",
          "revision",
          "entities",
        ]).has(member.name.getText(ast))
      )
        throw new Error("private projection envelope field");
    }
  }
}
/**
 * Negative control: each mutation of the real contract sources must be refused with its own error,
 * so a regression that accepts everything fails `pnpm check` instead of passing it.
 */
export function vocabularyPinRefusals(sources, pinnedVocabularyDigest) {
  /** The sources with `file` changed; throws when the pattern is no longer there. */
  const replaced = (file, pattern, replacement) => {
    const source = sources[file] ?? "";
    if (!(typeof pattern === "string" ? source.includes(pattern) : pattern.test(source)))
      throw new Error(`vocabulary negative control: ${pattern} not in ${file}`);
    return { ...sources, [file]: source.replace(pattern, replacement) };
  };
  const appended = (file, text) => ({
    ...sources,
    [file]: `${sources[file] ?? ""}\n${text}`,
  });
  /** Adds a private field to an interface's declaration, after any `extends` clause. */
  const widened = (name, field = "privateData") =>
    replaced(
      "browser-protocol.ts",
      new RegExp(`(export interface ${name}(?: extends \\w+)? \\{)`, "u"),
      `$1 readonly ${field}: string;`,
    );
  const violated = (name) => `${name}: shared projection field/type exclusion violated`;
  const cases = [
    // An added field, a private type behind a permitted name, a widened union.
    [
      "added field",
      replaced(
        "browser-protocol.ts",
        "readonly rainIntensity: number;",
        "readonly rainIntensity: number; readonly privateData: string;",
      ),
      violated("LivingWeather"),
    ],
    ["field after extends", widened("SelectionPhysical"), violated("SelectionPhysical")],
    ["field on history", widened("SelectionHistory"), violated("SelectionHistory")],
    ["field on an opening cause", widened("OpeningCause"), violated("OpeningCause")],
    ["field on a trace", widened("PublicDecisionTrace"), violated("PublicDecisionTrace")],
    [
      "field on private Why",
      widened("RecordedCounterfactualWhy"),
      violated("RecordedCounterfactualWhy"),
    ],
    [
      "private result on public Why",
      replaced(
        "browser-protocol.ts",
        "readonly counterfactual?: never",
        "readonly counterfactual?: RecordedCounterfactualWhy",
      ),
      "RecordedWhy: public vocabulary changed",
    ],
    [
      "added selection action",
      replaced(
        "browser-protocol.ts",
        "const SELECTION_ACTIONS = [",
        'const SELECTION_ACTIONS = ["other",',
      ),
      "SELECTION_ACTIONS: public vocabulary changed",
    ],
    ["authority field", widened("WorldDirectoryEntry", "grants"), violated("WorldDirectoryEntry")],
    [
      "private type behind a permitted name",
      replaced(
        "browser-protocol.ts",
        "readonly traces: PublicDecisionEvidence;",
        "readonly traces: CausalCommandView;",
      ),
      violated("RecordedWhyBase"),
    ],
    [
      "widened union",
      replaced("browser-protocol.ts", '| "freshness";', '| "freshness" | string;'),
      "PublicRoutineFeatureName: arbitrary public vocabulary",
    ],
    // The scene files: a changed field, augmentation, namespace, new type, new file.
    [
      "scene field",
      replaced(
        "scene-protocol.ts",
        "readonly audienceHash: string;",
        "readonly audienceHash: string; readonly privateData: string;",
      ),
      "successor scene vocabulary changed",
    ],
    [
      "module augmentation",
      appended(
        "browser-protocol.ts",
        'declare module "./scene-protocol.js" { interface SceneProjection { readonly privateData: string; } }',
      ),
      "browser-protocol.ts: contract module augmentation",
    ],
    [
      "namespace",
      appended(
        "scene-protocol.ts",
        "export namespace SceneProjection { export const privateData = 1; }",
      ),
      "scene-protocol.ts: contract module augmentation or namespace",
    ],
    [
      "new scene type",
      appended("scene-protocol.ts", "export type ScenePrivate = Record<string, unknown>;"),
      "successor scene vocabulary changed",
    ],
    [
      "new scene file",
      appended("scene-private.ts", "export interface ScenePrivate { readonly secret: string; }"),
      "successor scene vocabulary changed",
    ],
  ];
  const accepted = [];
  for (const [label, mutated, expected] of cases) {
    try {
      assertProjectionContracts(mutated, pinnedVocabularyDigest);
      accepted.push(`${label}: accepted`);
    } catch (error) {
      if (!String(error?.message).includes(expected))
        accepted.push(`${label}: refused with "${error?.message}", expected "${expected}"`);
    }
  }
  return { cases: cases.length, accepted };
}

export async function checkContractVocabulary(root, base) {
  const sources = await contractSources(root);
  const pinned = await reviewedVocabularyDigest(root, base);
  assertProjectionContracts(sources, pinned);
  const control = vocabularyPinRefusals(sources, pinned);
  if (control.accepted.length > 0)
    throw new Error(`vocabulary pin negative control failed:\n${control.accepted.join("\n")}`);
  console.log(`shared projection contract vocabulary verified; ${control.cases} mutations refused`);
}
