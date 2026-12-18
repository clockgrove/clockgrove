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
  type IssuedToken,
  type TrustedIssuerSetting,
  TrustedIssuers,
  trustedIssuersFromSettings,
} from "../src/trusted-issuers.js";
import { openGameStore } from "./private-game-store.js";

import {
  gameJournal,
  playerAnswer,
  playerHint,
  playerRefusal,
  scorePoints,
} from "./private-game-view.js";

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

function replayPrefix(
  game: ReturnType<ReturnType<typeof createPrivateGameWorld>["start"]>,
  journal: readonly GameEvent[],
) {
  // Replay inputs only. Each turn regenerates its hearings and awards for the new guest.
  for (const entry of journal) {
    switch (entry.kind) {
      case "action":
        if (game.act(entry.action).refusal) throw new Error("Inconsistent game journal");
        break;
      case "undo":
        game.undo();
        break;
      case "start-over":
        game.startOver();
        break;
    }
  }
}

function viewerId({ issuer, subject }: IssuedToken) {
  return createHash("sha256").update(JSON.stringify({ issuer, subject })).digest("hex");
}

function denied() {
  return json({ error: "authorization_refused" }, 403);
}

function explain(refusal: NonNullable<GameAnswer["refusal"]>, inspect: boolean) {
  const { code, reason } = refusal;
  return inspect ? { code, reason, rule: rules.get(code) } : playerRefusal(refusal);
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
  async function verify(request: Request, token?: string) {
    const credential =
      token ?? /^Bearer (\S+)$/iu.exec(request.headers.get("authorization") ?? "")?.[1];
    return credential && (await verifier.verifyToken(credential).catch(() => undefined));
  }

  async function ledger(
    request: Request,
    ownerPrincipal: (token: IssuedToken) => string | undefined,
  ): Promise<Response> {
    const verified = await verify(request);
    if (verified && verified.callerKind !== "service") {
      const viewer = viewerId(verified);
      if (verified.issuer === guest.issuer || (!ownerPrincipal(verified) && store.plays(viewer))) {
        store.audit(viewer, null, new URL(request.url).pathname, "deny");
        return denied();
      }
    }
    // The ordinary runtime still authenticates and authorizes every other caller.
    return new Response(null, { status: 204 });
  }

  async function fetch(
    request: Request,
    canInspect: (token: IssuedToken) => Promise<boolean>,
  ): Promise<Response> {
    const { pathname: path, searchParams } = new URL(request.url);
    const start = request.method === "POST" && path === "/v1/private-games";
    const route = /^\/v1\/private-games\/([^/]+)(?:\/([^/]+))?$/u.exec(path);
    const id = route?.[1];
    const operation = route?.[2] ?? "answer";
    const read =
      request.method === "GET" &&
      ["answer", "why", "score", "why-score", "journal", "recap", "hint"].includes(operation);
    const copy = request.method === "POST" && operation === "copy";
    const write =
      request.method === "POST" && ["act", "undo", "start-over", "restart"].includes(operation);
    if (!start && !(id && (read || write || copy))) return json({ error: "unknown-route" }, 404);

    const auth = request.headers.get("authorization");
    let token: string | undefined;
    let source: GameEvent[] | undefined;
    if (copy && id) {
      const caller = await verify(request);
      if (!caller || caller.callerKind === "service") return json({ error: "invalid-token" }, 401);
      if (await canInspect(caller)) source = store.inspectJournal(id);
      store.audit(viewerId(caller), id, operation, source ? "allow" : "deny");
      if (!source) return denied();
    }
    if (source || (start && auth === null)) {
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
    const verified = await verify(request, token);
    if (!verified || verified.callerKind === "service")
      return json({ error: "invalid-token" }, 401);
    const identity = { issuer: verified.issuer, subject: verified.subject };
    const owner = viewerId(verified);
    const issuer = { issue: () => ({ gameId: randomUUID(), guestId: owner }) };
    const inspect = read && (await canInspect(verified));
    const saved = !copy && id && store.read(id, owner, inspect);
    if (read && id) {
      store.audit(owner, id, operation, saved ? "allow" : "deny");
      if (!saved) return denied();
    }
    if (!start && !copy && !saved) return json({ error: "unknown-game" }, 404);
    let input: GameAction | undefined;
    try {
      const text = await body(request);
      if (text === undefined) return json({ error: "request-too-large" }, 413);
      if (source) {
        const value: unknown = JSON.parse(text);
        if (
          !value ||
          typeof value !== "object" ||
          Object.keys(value).length !== 1 ||
          !("position" in value) ||
          typeof value.position !== "number" ||
          !Number.isInteger(value.position)
        )
          return json({ error: "invalid-body" }, 400);
        const { position } = value;
        if (position < 1 || position > source.length) return json({ error: "unknown-event" }, 404);
        // The selected action may have more consequences beyond the requested position.
        let end = position;
        while (source[end]?.kind === "hearing" || source[end]?.kind === "point") end++;
        source = source.slice(0, end);
      } else if (operation === "act") {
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
      if (source) {
        // Validate facts under the recorded identity before regenerating them for the guest.
        try {
          world.replay(source);
        } catch {
          return json({ error: "durable_state_corrupt" }, 500);
        }
        replayPrefix(game, source);
      }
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
      return json({ answer: playerAnswer(answer), identity, token });
    }
    const game = world.resume(issuer, saved.journal);
    let answer: GameAnswer;
    switch (operation) {
      case "answer":
        return json(inspect ? game.read() : playerAnswer(game.read()));
      case "hint":
        return json({ hint: playerHint(playerAnswer(game.read())) });
      case "recap":
        return json({ journal: gameJournal(game, false) });
      case "score":
        return json({ score: game.read().score });
      case "why-score":
        return json({ points: scorePoints(game, inspect) });
      case "journal":
        return json({
          journal: gameJournal(game, inspect),
          refusals: saved.refusals.map((r) => explain(r, inspect)),
        });
      case "why": {
        if (!searchParams.size)
          return json({ refusal: saved.refusal && explain(saved.refusal, inspect) });
        const index = searchParams.get("event") ?? searchParams.get("refusal");
        if (searchParams.size !== 1 || !index || !/^[1-9]\d*$/u.test(index))
          return json({ error: "invalid-query" }, 400);
        const offset = Number(index) - 1;
        const missing = () => json({ error: "unknown-event" }, 404);
        if (searchParams.has("refusal")) {
          const refusal = saved.refusals[offset];
          return refusal ? json({ refusal: explain(refusal, inspect) }) : missing();
        }
        const journal = gameJournal(game, inspect);
        const event = journal[offset];
        if (!event) return missing();
        const entry = saved.journal[offset];
        const cause =
          entry?.kind === "undo"
            ? entry.action
            : entry && "cause" in entry
              ? entry.cause
              : undefined;
        return json({ event, cause: cause ? journal[cause - 1] : undefined });
      }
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
    return error ? json({ error }, 409) : json(playerAnswer(answer));
  }
  return { issuers, keys, close: store.close, fetch, ledger };
}
