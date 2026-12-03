// The browser-protocol vocabulary pin (issue 665: moved here from the web client's boundary check).
// The shared contract shapes, closed vocabularies and scene-vocabulary digest are the engine's own
// public surface, so `pnpm check` holds them whatever client reads them.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { contractDigest } from "./contract-drift.mjs";

// The successor scene vocabulary is pinned by one digest of every scene-*.ts contract file: its name
// and each top-level statement except imports, with function declaration bodies left out. Fixes
// inside a decoder function do not move it; a field, type, alias, constant (arrow functions
// included), class body, export, signature or new scene file does. Each file is
// digested by the contract-drift parse, so formatting and comments never count. After reviewing a
// deliberate vocabulary change, set the digest to the value the failure reports.
const SUCCESSOR_VOCABULARY_DIGEST =
  "84b7ec0eb3d357e746a0a5ce0537b76f4af14604354f765172ff54c4743c3725";
export function successorVocabularyDigest(sources) {
  const files = Object.keys(sources)
    .filter((name) => /^scene-[\w-]+\.ts$/u.test(name))
    .sort();
  const digests = files.map((name) => {
    const ast = ts.createSourceFile(
      name,
      sources[name],
      ts.ScriptTarget.Latest,
      true,
    );
    const declarations = ast.statements
      .filter((node) => !ts.isImportDeclaration(node))
      .map((node) =>
        ts.isFunctionDeclaration(node) && node.body
          ? `${node.getText(ast).slice(0, node.body.getStart(ast) - node.getStart(ast))};`
          : node.getText(ast),
      );
    return [name, contractDigest(name, declarations.join("\n"))];
  });
  return createHash("sha256").update(JSON.stringify(digests)).digest("hex");
}
/** Closed field AND type allowlist: adding an alias, index signature or inheritance fails. */
export function assertProjectionContracts(sources) {
  for (const [name, source] of Object.entries(sources)) {
    // No augmentation or namespace merges fields into a contract from outside its declaration.
    const file = ts.createSourceFile(
      name,
      source,
      ts.ScriptTarget.Latest,
      true,
    );
    if (file.statements.some((node) => ts.isModuleDeclaration(node)))
      throw new Error(
        `${name}: contract module augmentation or namespace forbidden`,
      );
  }
  const digest = successorVocabularyDigest(sources);
  if (digest !== SUCCESSOR_VOCABULARY_DIGEST)
    throw new Error(`successor scene vocabulary changed: digest ${digest}`);
  const ast = ts.createSourceFile(
    "browser-protocol.ts",
    sources["browser-protocol.ts"] ?? "",
    ts.ScriptTarget.Latest,
    true,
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
    LivingWeather: { rainIntensity: "number" },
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
    SelectionResource: { kind: '"food" | "water"', quantity: "number" },
    SelectionShelter: { rainProtection: "number" },
    SelectionAction: {
      kind: '"stay" | "seek-food" | "seek-shelter" | "seek-water"',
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
      selectionTier: '"reflex" | "utility"',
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
      cause:
        '"rain" | "growth" | "transfer" | "boundary-exchange" | "purchase" | "refund"',
      kind: '"food" | "water"',
      quantity: "number",
      objectId: "ObjectId",
      "fromObjectId?": "ObjectId",
      "processId?": "string",
      "boundaryId?": "string",
      "boundaryName?": "string",
      "actorId?": "ObjectId",
      "direction?": '"import" | "export"',
    },
    RecordedWhy: {
      version: "1",
      privacyClass: '"public_scene"',
      evidence: "typeof RECORDED_WHY_EVIDENCE",
      entry: "PublicCausalEntry",
      commandId: "CommandId",
      actionId: "ActionId | null",
      "channel?": "string",
      receiptStatus: '"pending" | "committed" | "rejected" | "failed"',
      traces: "PublicDecisionEvidence",
      "resourceCauses?": "readonly PublicResourceCause[]",
      schedules: "readonly PublicScheduledAction[]",
      links: "PublicCausalLinks",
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
      "unavailable",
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
    RecordedWhyEntry:
      "| { readonly commandId: CommandId } | { readonly eventId: EventId } | { readonly scheduleId: string; readonly idempotencyKey: string }",
    RecordedWhyRequest:
      "BrowserScope & { readonly version: 1; readonly includeResourceCauses?: true } & RecordedWhyEntry",
    PublicCausalEntry:
      '| { readonly kind: "command" } | { readonly kind: "event"; readonly eventId: EventId } | { readonly kind: "scheduled-action"; readonly scheduleId: string; readonly idempotencyKey: string }',
  };
  aliases.WorldReadiness =
    '| { readonly version: 1; readonly readiness: "ready" } | { readonly error: "world_not_ready"; readonly readiness: "provisioning" | "failed" }';
  for (const [name, expected] of Object.entries(aliases)) {
    const alias = ast.statements.find(
      (node) => ts.isTypeAliasDeclaration(node) && node.name.text === name,
    );
    const text = alias?.type
      .getText(ast)
      .replace(/\s+/gu, " ")
      .replaceAll("; }", " }")
      .trim();
    if (text !== expected)
      throw new Error(`${name}: public vocabulary changed`);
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
  const seen = new Set();
  for (const node of ast.statements) {
    if (!ts.isInterfaceDeclaration(node) || !(node.name.text in shapes))
      continue;
    const name = node.name.text;
    seen.add(name);
    const expected = shapes[name];
    const heritage =
      node.heritageClauses?.map((clause) => clause.getText(ast)).join(" ") ??
      "";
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
        "RecordedWhy",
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
      actual[`${member.name.getText(ast)}${member.questionToken ? "?" : ""}`] =
        member.type.getText(ast);
    }
    if (JSON.stringify(actual) !== JSON.stringify(expected))
      throw new Error(
        `${name}: shared projection field/type exclusion violated`,
      );
  }
  if (seen.size !== Object.keys(shapes).length)
    throw new Error("missing closed projection contract");
  // Message envelopes may only reference the closed scene vocabulary and scope.
  const message = ast.statements.find(
    (node) =>
      ts.isTypeAliasDeclaration(node) && node.name.text === "ProjectionMessage",
  );
  if (!message || !ts.isUnionTypeNode(message.type))
    throw new Error("missing projection envelope");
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
    if (!ts.isTypeLiteralNode(variant))
      throw new Error("projection envelope must be closed");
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
export function vocabularyPinRefusals(sources) {
  /** The sources with `file` changed; throws when the pattern is no longer there. */
  const replaced = (file, pattern, replacement) => {
    const source = sources[file] ?? "";
    if (
      !(typeof pattern === "string"
        ? source.includes(pattern)
        : pattern.test(source))
    )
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
  const violated = (name) =>
    `${name}: shared projection field/type exclusion violated`;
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
    [
      "field after extends",
      widened("SelectionPhysical"),
      violated("SelectionPhysical"),
    ],
    [
      "field on history",
      widened("SelectionHistory"),
      violated("SelectionHistory"),
    ],
    [
      "field on a trace",
      widened("PublicDecisionTrace"),
      violated("PublicDecisionTrace"),
    ],
    [
      "authority field",
      widened("WorldDirectoryEntry", "grants"),
      violated("WorldDirectoryEntry"),
    ],
    [
      "private type behind a permitted name",
      replaced(
        "browser-protocol.ts",
        "readonly traces: PublicDecisionEvidence;",
        "readonly traces: CausalCommandView;",
      ),
      violated("RecordedWhy"),
    ],
    [
      "widened union",
      replaced(
        "browser-protocol.ts",
        '| "freshness";',
        '| "freshness" | string;',
      ),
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
      appended(
        "scene-protocol.ts",
        "export type ScenePrivate = Record<string, unknown>;",
      ),
      "successor scene vocabulary changed",
    ],
    [
      "new scene file",
      appended(
        "scene-private.ts",
        "export interface ScenePrivate { readonly secret: string; }",
      ),
      "successor scene vocabulary changed",
    ],
  ];
  const accepted = [];
  for (const [label, mutated, expected] of cases) {
    try {
      assertProjectionContracts(mutated);
      accepted.push(`${label}: accepted`);
    } catch (error) {
      if (!String(error?.message).includes(expected))
        accepted.push(
          `${label}: refused with "${error?.message}", expected "${expected}"`,
        );
    }
  }
  return { cases: cases.length, accepted };
}

export async function checkContractVocabulary(root) {
  const contracts = path.join(root, "packages/contracts/src");
  const names = (await readdir(contracts)).filter((name) =>
    name.endsWith(".ts"),
  );
  const sources = Object.fromEntries(
    await Promise.all(
      names.map(async (name) => [
        name,
        await readFile(path.join(contracts, name), "utf8"),
      ]),
    ),
  );
  assertProjectionContracts(sources);
  const control = vocabularyPinRefusals(sources);
  if (control.accepted.length > 0)
    throw new Error(
      `vocabulary pin negative control failed:\n${control.accepted.join("\n")}`,
    );
  console.log(
    `shared projection contract vocabulary verified; ${control.cases} mutations refused`,
  );
}
