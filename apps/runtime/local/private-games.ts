import { createHash, randomUUID } from "node:crypto";
import { decodeOpaqueId } from "@clockgrove/contracts";
import {
  createPrivateGameWorld,
  type GameAction,
  type GameAnswer,
  type GameEvent,
  type PrivateGameDefinition,
} from "@clockgrove/simulator";
import { SignJWT } from "jose";
import {
  type TrustedIssuerSetting,
  TrustedIssuers,
  trustedIssuersFromSettings,
} from "../src/trusted-issuers.js";
import { openGameStore } from "./private-game-store.js";

const guest = {
  kind: "shared-key",
  issuer: "urn:clockgrove:private-games",
  audience: "clockgrove-local",
} as const;

const rules = new Map(
  Object.entries({
    won: "Winning ends play",
    "turn-limit": "Active turn limit",
    "not-joined": "Visitor membership",
    "unknown-space": "Known visitor space",
    "no-exit": "Exit from the current room",
    "too-dark": "Exit visibility",
    "entry-denied": "Destination entry policy",
    "unknown-target": "Unique visible target",
    group: "Individual discovery",
    "not-light": "Light source required",
    "policy-denied": "Visitor action policy",
    unavailable: "Local movable object required",
    anchored: "Fixed object",
    "space-only": "Room boundary",
    "invalid-crossing": "Inventory crossing",
    "wrong-placement": "Current object placement",
    "not-held": "Possession required",
    inaccessible: "Container access",
    full: "Container capacity",
    "unknown-use": "Supported use",
    "same-object": "Distinct tool and target",
    "tool-unreachable": "Tool reach",
    "target-unreachable": "Target reach",
    "tool-unsupported": "Tool capability",
    "target-unsupported": "Target capability",
    "missing-physics": "Physical properties required",
    unusable: "Object condition",
    "already-opened": "Closed target required",
  }),
);

// The longest request names only two objects. Leave room for long public handles.
const MAX_BODY = 8 * 1024;
async function body(request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const bytes = new Uint8Array(MAX_BODY);
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    if (length + value.length > MAX_BODY) {
      await reader.cancel();
      return undefined;
    }
    bytes.set(value, length);
    length += value.length;
  }
}

function action(value: unknown): GameAction | undefined {
  if (!value || typeof value !== "object" || !("kind" in value)) return;
  const fields = Object.keys(value).length;
  const { kind } = value;
  switch (kind) {
    case "move":
      if (fields === 2 && "exit" in value && typeof value.exit === "string" && value.exit)
        return { kind, exit: value.exit };
      return;
    case "listen":
    case "touch":
      return fields === 1 ? { kind } : undefined;
    case "light":
    case "extinguish":
    case "put-out":
      if (fields === 2 && "target" in value)
        return {
          kind: kind === "put-out" ? "extinguish" : kind,
          target: decodeOpaqueId(value.target, "ObjectId"),
        };
      return;
    case "take":
    case "pickup":
    case "drop":
      if (fields === 2 && "objectId" in value)
        return {
          kind: kind === "take" ? "pickup" : kind,
          objectId: decodeOpaqueId(value.objectId, "ObjectId"),
        };
      return;
    case "put":
      if (fields === 3 && "objectId" in value && "containerId" in value)
        return {
          kind,
          objectId: decodeOpaqueId(value.objectId, "ObjectId"),
          containerId: decodeOpaqueId(value.containerId, "ObjectId"),
        };
      return;
    case "use":
      if (fields === 4 && "toolId" in value && "targetId" in value && "use" in value) {
        const { use } = value;
        if (use === "strike" || use === "pry" || use === "open" || use === "consume")
          return {
            kind,
            toolId: decodeOpaqueId(value.toolId, "ObjectId"),
            targetId: decodeOpaqueId(value.targetId, "ObjectId"),
            use,
          };
      }
      return;
    default:
      return;
  }
}

function publicEvent(event: GameEvent) {
  if (event.kind === "action") return { kind: event.kind, action: event.action };
  if (event.kind === "hearing")
    return {
      kind: event.kind,
      cause: event.cause,
      text: event.hearing.text,
      change: event.hearing.kind,
    };
  return event;
}

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "cache-control": "no-store" } });
}

export function openPrivateGames(options: {
  definition: PrivateGameDefinition;
  directory: string;
  now: () => number;
  issuers: readonly TrustedIssuerSetting[];
  keys: Readonly<Record<string, string>>;
}) {
  const store = openGameStore(options.directory, options.now);
  const issuers = [...options.issuers, guest];
  const keys = { ...options.keys, [guest.issuer]: store.key };
  const verifier = new TrustedIssuers(
    trustedIssuersFromSettings(JSON.stringify(issuers), JSON.stringify(keys), "local"),
    async () => undefined,
  );
  async function fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const start = request.method === "POST" && path === "/v1/private-games";
    const route = /^\/v1\/private-games\/([^/]+)(?:\/([^/]+))?$/u.exec(path);
    const id = route?.[1];
    const operation = route?.[2] ?? "answer";
    const read =
      request.method === "GET" &&
      ["answer", "why", "score", "why-score", "journal"].includes(operation);
    const write =
      request.method === "POST" && ["act", "undo", "start-over", "restart"].includes(operation);
    if (!start && !(id && (read || write))) return json({ error: "unknown-route" }, 404);

    const auth = request.headers.get("authorization");
    let token: string | undefined;
    if (start && auth === null) {
      // A local guest can resume over a long campaign without a refresh service.
      token = await new SignJWT({})
        .setProtectedHeader({ alg: "HS256" })
        .setIssuer(guest.issuer)
        .setAudience(guest.audience)
        .setSubject(randomUUID())
        .setIssuedAt()
        .setExpirationTime("365d")
        .sign(Buffer.from(store.key, "base64url"));
    }
    const credential = token ?? /^Bearer (\S+)$/iu.exec(auth ?? "")?.[1];
    const verified = credential && (await verifier.verifyToken(credential).catch(() => undefined));
    if (!verified || verified.callerKind === "service")
      return json({ error: "invalid-token" }, 401);
    const identity = { issuer: verified.issuer, subject: verified.subject };
    const owner = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const issuer = { issue: () => ({ gameId: randomUUID(), guestId: owner }) };
    const saved = id && store.read(id, owner);
    if (!start && !saved) return json({ error: "unknown-game" }, 404);
    let input: GameAction | undefined;
    try {
      const text = await body(request);
      if (text === undefined) return json({ error: "request-too-large" }, 413);
      if (operation === "act") {
        input = action(JSON.parse(text));
        if (!input) return json({ error: "invalid-action" }, 400);
      } else if (text && !/^\s*\{\s*\}\s*$/u.test(text))
        return json({ error: "invalid-body" }, 400);
    } catch {
      return json({ error: "invalid-body" }, 400);
    }
    const world = createPrivateGameWorld(options.definition, issuer);
    if (!saved) {
      const game = world.start(issuer);
      const answer = game.read();
      if (
        !store.create(
          answer.gameId,
          owner,
          game.snapshot().journal,
          identity.issuer === guest.issuer,
        )
      )
        return json({ error: "world-full" }, 409);
      return json({ answer, identity, token });
    }
    const game = world.resume(issuer, saved.journal);
    let answer: GameAnswer;
    switch (operation) {
      case "answer":
        return json(game.read());
      case "score":
        return json({ score: game.read().score });
      case "why-score":
        return json({
          points: game
            .why()
            .map((point) =>
              "soundId" in point.event ? { ...point, event: { kind: point.event.kind } } : point,
            ),
        });
      case "journal":
        return json({ journal: saved.journal.map(publicEvent) });
      case "why":
        return json({
          refusal: saved.refusal && { ...saved.refusal, rule: rules.get(saved.refusal.code) },
        });
      case "undo":
        answer = game.undo();
        break;
      case "start-over":
      case "restart":
        answer = game.startOver();
        break;
      default:
        if (!input) return json({ error: "invalid-action" }, 400);
        answer = game.act(input);
    }
    if (answer.refusal && !rules.has(answer.refusal.code)) throw new Error("Unknown refusal code");
    const error = saved.save(game.snapshot().journal, answer.refusal);
    return error ? json({ error }, 409) : json(answer);
  }
  return { issuers, keys, close: store.close, fetch };
}
