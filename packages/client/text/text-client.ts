import {
  ApiRefusal,
  type BrowserScope,
  type CredentialProvider,
  decodeOpaqueId,
  type FollowDisposition,
  type InfluenceReceipt,
  type Refused,
  type SayReceipt,
  type SceneProjection,
  SceneProjectionClient,
  type SceneSocketFactory,
  type SceneStreamStatus,
  sceneSocket,
  type WorldAccess,
  WorldClient,
} from "../src/index.js";

export type TextCommand =
  | { readonly kind: "say"; readonly actorId: string; readonly text: string }
  | { readonly kind: "influence"; readonly objectId: string; readonly resourceKind: string }
  | { readonly kind: "go"; readonly spaceId: string }
  | { readonly kind: "tasks"; readonly applicationRunId: string }
  | {
      readonly kind: "settings";
      readonly read?: "consent" | "mute";
      readonly actorId?: string;
      readonly sessionId?: string;
    }
  | { readonly kind: "home" }
  | { readonly kind: "ecology" }
  | { readonly kind: "residents"; readonly actorId: string; readonly beforeSequence?: string }
  | { readonly kind: "journal"; readonly afterEventId?: string }
  | { readonly kind: "help" }
  | { readonly kind: "quit" }
  | { readonly kind: "invalid"; readonly message: string };

export const TEXT_CLIENT_HELP = [
  "Commands:",
  "  say <actorId> <text...>              have an actor speak a line aloud",
  "  influence <objectId> <resourceKind>  offer one unit of a resource to an entity",
  "  go <spaceId>                         change the viewed space",
  "  residents <actorId> [beforeSequence] read a resident life history; IDs may be JSON strings",
  "  ecology                              read public weather, resources, vegetation and envelope status",
  "  home                                 read the world directory and current world status",
  "  journal [afterEventId]               read the feed and away summary without marking it read",
  "    Cursor may be a JSON string (use JSON.stringify to preserve whitespace and escapes).",
  "  tasks <applicationRunId>              read an authorized authoring workflow and its evidence",
  "    Run ID may be a JSON string to preserve whitespace and escapes.",
  "  settings [consent <actorId> <sessionId> | mute <actorId> [sessionId]]",
  "    Identifiers may be JSON strings to preserve whitespace and escapes.",
  "  help                                 show this list",
  "  quit                                 disconnect and exit",
].join("\n");

/** Simulated milliseconds as a clock reading: `HH:MM:SS`, with the day once one has passed. */
export function formatClock(ms: bigint): string {
  const seconds = ms / 1000n;
  const day = seconds / 86_400n;
  const time = [(seconds / 3600n) % 24n, (seconds / 60n) % 60n, seconds % 60n]
    .map((part) => part.toString().padStart(2, "0"))
    .join(":");
  return day > 0n ? `day ${day} ${time}` : time;
}

/** The scene as plain text: clock, spaces and who is in them, what is happening, each actor. */
export function renderScene(scene: SceneProjection): string {
  const names = new Map(
    scene.entities.map((entity) => [
      entity.objectId as string,
      entity.presentation.label === entity.objectId
        ? entity.objectId
        : `${entity.presentation.label} (${entity.objectId})`,
    ]),
  );
  const name = (id: string) => names.get(id) ?? id;
  const lines = [
    `Scene ${scene.spaceId}, revision ${scene.revision}, clock ${formatClock(scene.simulationTime)} (${scene.simulationTime} ms simulated), rain ${scene.weather.rainIntensity}`,
    "Spaces:",
  ];
  for (const space of scene.hierarchy) {
    const within = space.parentSpaceId === undefined ? "" : ` in ${space.parentSpaceId}`;
    const label =
      space.label === space.spaceId ? space.spaceId : `${space.label} (${space.spaceId})`;
    lines.push(
      space.spaceId === scene.spaceId
        ? `  * ${label}${within} (here): ${[...names.values()].join(", ") || "nobody"}`
        : `  - ${label}${within}`,
    );
  }
  const happening = [
    ...(scene.movements ?? []).map(({ objectId, startedAt, endedAt }) =>
      endedAt === undefined
        ? `${name(objectId)} is walking (since ${formatClock(startedAt)})`
        : `${name(objectId)} stopped walking at ${formatClock(endedAt)}`,
    ),
    ...(scene.activities ?? []).map(
      ({ objectId, action, words, atTarget }) =>
        `${name(objectId)} is doing ${action}${words === undefined ? "" : ` (${words})`}${atTarget ? " at its target" : ""}`,
    ),
    ...(scene.privateCognition ?? []).map(
      (entry) =>
        `${name(entry.actorId)} ${entry.kind} about ${name(entry.targetObjectId)}: ${entry.value}`,
    ),
  ];
  lines.push("Happening:", ...(happening.length ? happening : ["nothing visible"]).map(indent));
  lines.push("Actors:");
  for (const entity of scene.entities) {
    const movement = scene.movements?.find((entry) => entry.objectId === entity.objectId);
    const doing =
      movement === undefined
        ? "still"
        : { active: "walking", completed: "arrived", interrupted: "stopped" }[movement.status];
    const summary = scene.interactions.find((entry) => entry.entityId === entity.objectId);
    const enabled = summary?.actions.filter((action) => action.availability === "enabled");
    const denied = summary?.actions.flatMap((action) =>
      action.availability === "disabled" ? [`${action.kind} (${action.reason})`] : [],
    );
    lines.push(
      `  ${name(entity.objectId)} [${summary?.mode ?? entity.archetypeId}] at ${entity.pose.coordinates.join(",")}: ${doing}` +
        (enabled?.length ? `; can ${enabled.map((action) => action.kind).join(", ")}` : "") +
        (denied?.length ? `; may not ${denied.join(", ")}` : ""),
    );
  }
  return `${lines.join("\n")}\n`;
}

function indent(line: string): string {
  return `  ${line}`;
}

export function parseCommand(line: string): TextCommand | undefined {
  const [word, ...rest] = line.trim().split(/\s+/u);
  if (!word) return undefined;
  const [first, second] = rest;
  switch (word) {
    case "say":
      return first && rest.length > 1
        ? { kind: "say", actorId: first, text: rest.slice(1).join(" ") }
        : { kind: "invalid", message: "usage: say <actorId> <text...>" };
    case "influence":
      return first && second && rest.length === 2
        ? { kind: "influence", objectId: first, resourceKind: second }
        : { kind: "invalid", message: "usage: influence <objectId> <resourceKind>" };
    case "go":
      return first && rest.length === 1
        ? { kind: "go", spaceId: first }
        : { kind: "invalid", message: "usage: go <spaceId>" };
    case "ecology":
      return rest.length === 0
        ? { kind: "ecology" }
        : { kind: "invalid", message: "usage: ecology" };
    case "home":
      return rest.length === 0 ? { kind: "home" } : { kind: "invalid", message: "usage: home" };
    case "residents": {
      try {
        const argument = line.trim().slice(word.length).trim();
        const match = /^("(?:[^"\\]|\\.)*"|[^\s"]+)(?:\s+(0|[1-9][0-9]*))?$/u.exec(argument);
        if (match === null) throw new Error("invalid residents arguments");
        const actorId = decodeOpaqueId(
          match[1]!.startsWith('"') ? JSON.parse(match[1]!) : match[1],
          "ObjectId",
        );
        return {
          kind: "residents",
          actorId,
          ...(match[2] === undefined ? {} : { beforeSequence: match[2] }),
        };
      } catch {
        return { kind: "invalid", message: "usage: residents <actorId> [beforeSequence]" };
      }
    }
    case "settings": {
      try {
        const argument = line.trim().slice(word.length).trim();
        if (!argument) return { kind: "settings" };
        const tokens: string[] = [];
        let consumed = 0;
        for (const match of argument.matchAll(/(?:^|\s+)("(?:[^"\\]|\\.)*"|[^\s"]+)/gu)) {
          if (match.index !== consumed) throw new Error("invalid settings arguments");
          tokens.push(match[1]!);
          consumed = match.index + match[0].length;
        }
        if (consumed !== argument.length) throw new Error("invalid settings arguments");
        const [read, ...idsText] = tokens;
        if (read !== "consent" && read !== "mute") throw new Error("invalid settings read");
        const ids = idsText.map((token) =>
          decodeOpaqueId(token.startsWith('"') ? JSON.parse(token) : token, "ObjectId"),
        );
        if (ids.length < 1 || ids.length > 2 || (read === "consent" && ids.length !== 2))
          throw new Error("invalid settings arguments");
        return {
          kind: "settings",
          read,
          actorId: ids[0]!,
          ...(ids[1] === undefined ? {} : { sessionId: ids[1] }),
        };
      } catch {
        return {
          kind: "invalid",
          message: "usage: settings [consent <actorId> <sessionId> | mute <actorId> [sessionId]]",
        };
      }
    }
    case "tasks": {
      const argument = line.trim().slice(word.length).trim();
      try {
        const value = argument.startsWith('"')
          ? JSON.parse(argument)
          : rest.length === 1
            ? first
            : undefined;
        return { kind: "tasks", applicationRunId: decodeOpaqueId(value, "RunId") };
      } catch {
        return { kind: "invalid", message: "usage: tasks <applicationRunId>" };
      }
    }
    case "journal": {
      const argument = line.trim().slice(word.length).trim();
      if (argument.startsWith('"')) {
        try {
          const afterEventId: unknown = JSON.parse(argument);
          if (typeof afterEventId === "string" && afterEventId.length > 0) {
            return { kind: "journal", afterEventId: decodeOpaqueId(afterEventId, "EventId") };
          }
        } catch {
          return { kind: "invalid", message: "usage: journal [afterEventId]" };
        }
        return { kind: "invalid", message: "usage: journal [afterEventId]" };
      }
      return rest.length <= 1
        ? { kind: "journal", ...(first === undefined ? {} : { afterEventId: first }) }
        : { kind: "invalid", message: "usage: journal [afterEventId]" };
    }
    case "help":
    case "quit":
      return { kind: word };
    default:
      return { kind: "invalid", message: `unknown command "${word}"; type help` };
  }
}

function sayLine(receipt: SayReceipt | Refused): string {
  if ("refused" in receipt) return `say refused: ${receipt.refused}`;
  const { speech, attribution } = receipt;
  return `${speech.speakerId} said "${speech.text}" (message ${speech.messageId}, by ${attribution.principalId})`;
}

function influenceLine(receipt: InfluenceReceipt | Refused): string {
  if ("refused" in receipt) return `influence refused: ${receipt.refused}`;
  return receipt.status === "rejected"
    ? `influence on ${receipt.objectId} rejected: ${receipt.reason} (command ${receipt.commandId})`
    : `influence on ${receipt.objectId} committed at revision ${receipt.revision} (command ${receipt.commandId}): ${receipt.consequences.map((c) => c.type).join(", ") || "no consequence"}`;
}

export interface TextClientOptions {
  readonly origin: string;
  readonly credential: CredentialProvider;
  readonly scope: BrowserScope;
  readonly input: AsyncIterable<string>;
  readonly output: { write(text: string): unknown };
  readonly openSocket?: SceneSocketFactory;
  readonly fetch?: typeof fetch;
}

export interface TextClientHandle {
  /** Settles once the input ends or `quit` is read. */
  readonly done: Promise<void>;
  stop(): Promise<void>;
}

/** Prints the scene feed of one scope and sends the commands read from `input`, one per line. */
export async function runTextClient(options: TextClientOptions): Promise<TextClientHandle> {
  const { origin, credential, output } = options;
  const open =
    options.openSocket ??
    ((scope, key, signal) =>
      sceneSocket(scope, key, origin, signal === undefined ? {} : { signal }));
  const world = new WorldClient(origin, options.fetch ? { fetch: options.fetch } : {});
  const print = (text: string) => output.write(text.endsWith("\n") ? text : `${text}\n`);
  let scope = options.scope;
  let latest: SceneProjection | undefined;
  let stream: SceneProjectionClient | undefined;
  let stopped = false;
  const reads = new AbortController();

  const watch = async (next: BrowserScope) => {
    await stream?.disconnect();
    scope = next;
    latest = undefined;
    let shown: SceneStreamStatus | undefined;
    stream = new SceneProjectionClient(
      scope,
      (signal) => open(next, credential, signal),
      (status, _, scene) => {
        if (scene && scene !== latest) print(renderScene(scene));
        latest = scene ?? latest;
        if (status !== shown && status !== "ready") print(`status: ${status}`);
        shown = status;
      },
    );
    await stream.connect();
  };
  const access = (): WorldAccess => ({
    credential,
    scope,
    unauthorized: () => print("status: authorization_lost (the runtime refused the credential)"),
  });
  // A space in the current scene's hierarchy (the authority space or a nested region) is observed
  // on the socket already open; only another authority space needs a socket of its own.
  const view = (next: BrowserScope, said: string) => {
    if (latest?.hierarchy.some((space) => space.spaceId === next.spaceId)) {
      print(`${said}; viewing ${next.spaceId} on the ${scope.spaceId} feed`);
      return;
    }
    print(`${said}; connecting to ${next.spaceId}`);
    return watch(next);
  };
  const go = async (spaceId: string) => {
    const target = decodeOpaqueId(spaceId, "SpaceId");
    const answer: FollowDisposition | "changed" | "failed" | "denied" =
      await world.changeViewedSpace(access(), target);
    if (answer === "changed") return view({ ...scope, spaceId: target }, `go ${spaceId}: changed`);
    if (typeof answer === "string") return void print(`go ${spaceId}: ${answer}`);
    if (!("scope" in answer)) return void print(`go ${spaceId}: ${answer.disposition}`);
    return view(answer.scope, `go ${spaceId}: ${answer.disposition}`);
  };
  const home = async () => {
    try {
      const directory = await world.readDirectory(credential, reads.signal);
      const status = await world.readWorldStatus(credential, scope, reads.signal);
      const json = (value: unknown) =>
        JSON.stringify(value, (_, field) => (typeof field === "bigint" ? field.toString() : field));
      print(`Home directory: ${json(directory)}\nHome status: ${json(status)}`);
    } catch (error) {
      if (!(error instanceof ApiRefusal)) throw error;
      print(`home refused: ${error.reason ?? error.status}`);
    }
  };
  const ecology = async () => {
    try {
      print(`Ecology: ${JSON.stringify(await world.readEcology(credential, scope, reads.signal))}`);
    } catch (error) {
      if (!(error instanceof ApiRefusal)) throw error;
      print(`ecology refused: ${error.reason ?? error.status}`);
    }
  };
  const residents = async (command: Extract<TextCommand, { kind: "residents" }>) => {
    try {
      const history = await world.readResidentHistory(
        credential,
        {
          version: 1,
          ...scope,
          actorId: decodeOpaqueId(command.actorId, "ObjectId"),
          ...(command.beforeSequence === undefined
            ? {}
            : { beforeSequence: command.beforeSequence }),
        },
        reads.signal,
      );
      print(`Residents: ${JSON.stringify(history)}`);
    } catch (error) {
      if (!(error instanceof ApiRefusal)) throw error;
      print(`residents refused: ${error.reason ?? error.status}`);
    }
  };
  const journal = async (afterEventId?: string) => {
    try {
      const after =
        afterEventId === undefined ? undefined : decodeOpaqueId(afterEventId, "EventId");
      const status = await world.readWorldStatus(credential, scope, reads.signal);
      const summary = await world.readAwaySummary(credential, scope, reads.signal, after);
      const json = (value: unknown) =>
        JSON.stringify(value, (_, field) => (typeof field === "bigint" ? field.toString() : field));
      print(`Journal feed: ${json(status.feed)}\nJournal summary: ${json(summary)}`);
    } catch (error) {
      if (!(error instanceof ApiRefusal)) throw error;
      print(`journal refused: ${error.reason ?? error.status}`);
    }
  };
  const tasks = async (applicationRunId: string) => {
    try {
      const view = await world.readAuthoringWorkflow(
        credential,
        { version: 1, ...scope, applicationRunId: decodeOpaqueId(applicationRunId, "RunId") },
        reads.signal,
      );
      print(
        `Tasks: ${JSON.stringify(view, (_, value) => (typeof value === "bigint" ? value.toString() : value))}`,
      );
    } catch (error) {
      if (!(error instanceof ApiRefusal)) throw error;
      print(`tasks refused: ${error.reason ?? error.status}`);
    }
  };
  const settings = async (command: Extract<TextCommand, { kind: "settings" }>) => {
    try {
      const target = {
        version: 1 as const,
        ...scope,
        actorId: command.actorId!,
        sessionId: command.sessionId ?? null,
      };
      const view =
        command.read === "consent"
          ? await world.readDeliveryConsent(credential, target, reads.signal)
          : command.read === "mute"
            ? await world.readActorMute(credential, target, reads.signal)
            : await world.readSettings(credential, scope, reads.signal);
      print(`Settings${command.read ? " " + command.read : ""}: ${JSON.stringify(view)}`);
    } catch (error) {
      if (!(error instanceof ApiRefusal)) throw error;
      print(`settings refused: ${error.reason ?? error.status}`);
    }
  };
  const run = async (command: TextCommand) => {
    switch (command.kind) {
      case "settings":
        return settings(command);
      case "residents":
        return residents(command);
      case "say":
        return print(
          sayLine(
            await world.say(access(), decodeOpaqueId(command.actorId, "ObjectId"), command.text),
          ),
        );
      case "influence":
        return print(
          influenceLine(
            await world.influence(
              access(),
              decodeOpaqueId(command.objectId, "ObjectId"),
              command.resourceKind,
              latest?.revision.toString(),
            ),
          ),
        );
      case "go":
        return go(command.spaceId);
      case "ecology":
        return ecology();
      case "home":
        return home();
      case "tasks":
        return tasks(command.applicationRunId);
      case "journal":
        return journal(command.afterEventId);
      case "help":
        return print(TEXT_CLIENT_HELP);
      case "invalid":
        return print(command.message);
      case "quit":
        return;
    }
  };
  const stop = async () => {
    stopped = true;
    reads.abort();
    await stream?.disconnect();
  };
  await watch(scope);
  const done = (async () => {
    for await (const line of options.input) {
      if (stopped) return;
      const command = parseCommand(line);
      if (command?.kind === "quit") return;
      if (command) await run(command);
    }
  })();
  return { done, stop };
}
