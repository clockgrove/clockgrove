import { randomUUID } from "node:crypto";

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const note = (tool: string, words: string) =>
  Buffer.from(JSON.stringify({ tool, app: "probe", version: "1", words })).toString("base64url");

// At most 300 characters of a body, with any token in it redacted.
function excerpt(text: string) {
  let shown = text;
  try {
    shown = JSON.stringify(JSON.parse(text), (key, value) =>
      key === "token" ? "[redacted]" : value,
    );
  } catch {}
  return JSON.stringify(shown.slice(0, 300));
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function post(
  fetcher: Fetcher,
  origin: string,
  route: string,
  body: object,
  headers: Record<string, string>,
  check: (status: number, value: unknown, response: Response) => boolean,
) {
  const response = await fetcher(`${origin}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  if (!check(response.status, value, response))
    throw new Error(`POST ${route} answered ${response.status}: ${excerpt(text)}`);
  return { value, response };
}

/**
 * Starts a guest private game on `origin` with no credential and plays one `listen`, which every
 * game accepts with no target. Returns the game, its guest token and identity, and both answers.
 */
export async function guestGameProbe(origin: string, fetcher: Fetcher = fetch) {
  const started = await post(
    fetcher,
    origin,
    "/v1/private-games",
    {},
    { "Clockgrove-Call": note("begin", "Play") },
    (status, value) =>
      status === 200 &&
      record(value) &&
      record(value.answer) &&
      typeof value.answer.gameId === "string" &&
      typeof value.answer.turn === "number" &&
      value.answer.outcome === "playing" &&
      record(value.identity) &&
      typeof value.identity.issuer === "string" &&
      typeof value.identity.subject === "string" &&
      typeof value.token === "string",
  );
  const {
    answer: start,
    identity,
    token,
  } = started.value as {
    answer: Record<string, unknown> & { gameId: string; turn: number };
    identity: { issuer: string; subject: string };
    token: string;
  };
  const gameId = start.gameId;
  const acted = await post(
    fetcher,
    origin,
    `/v1/private-games/${gameId}/act?actionId=${randomUUID()}`,
    { kind: "listen" },
    { authorization: `Bearer ${token}`, "Clockgrove-Call": note("listen", "Listen") },
    (status, value, response) =>
      status === 200 &&
      record(value) &&
      value.gameId === gameId &&
      value.turn === start.turn + 1 &&
      !value.refusal &&
      /^[1-9]\d*$/u.test(response.headers.get("Clockgrove-Call-Sequence") ?? ""),
  );
  return {
    gameId,
    token,
    identity,
    start,
    act: acted.value as Record<string, unknown> & { gameId: string; turn: number },
  };
}

/** Asserts that `origin` serves no private games: a start answers 404 `private-games-not-served`. */
export async function privateGamesNotServed(origin: string, fetcher: Fetcher = fetch) {
  await post(
    fetcher,
    origin,
    "/v1/private-games",
    {},
    { "Clockgrove-Call": note("begin", "Play") },
    (status, value) =>
      status === 404 &&
      record(value) &&
      Object.keys(value).length === 1 &&
      value.error === "private-games-not-served",
  );
}
