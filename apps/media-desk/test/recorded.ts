// Recorded adapters, a memory keeper and a world signer, so journeys run the desk offline.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { ShadowModelOutcome } from "@clockgrove/application";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import sharp from "sharp";
import { createDesk, type DeskDeps } from "../src/desk.js";
import { memoryLedger } from "../src/ledger.js";
import type { ImageFindings, Keeper, MediaKind, WorldMode } from "../src/ports.js";
import { createDeskServer } from "../src/server.js";
import { createTicketBook } from "../src/tickets.js";

interface Answers {
  readonly match: { readonly status: "clear" | "match"; readonly costMicrousd: number };
  readonly findings: ImageFindings;
  readonly classifyCostMicrousd: number;
  readonly describe: { readonly text: string; readonly costMicrousd: number };
  readonly transcribe: { readonly text: string; readonly costMicrousd: number };
  readonly judge: ShadowModelOutcome;
}
const recorded = JSON.parse(
  readFileSync(new URL("./fixtures/recorded-answers.json", import.meta.url), "utf8"),
) as { base: Answers; scenarios: Record<string, Partial<Answers>> };

export const fixture = (name: string) =>
  new Uint8Array(readFileSync(new URL(`./fixtures/${name}`, import.meta.url)));

/** The iPhone HEIC decoded by heic-decode and downscaled by sharp, to keep journeys quick. */
export async function smallPhoto(): Promise<Uint8Array> {
  const decode = createRequire(import.meta.url)("heic-decode") as (input: {
    buffer: Uint8Array;
  }) => Promise<{ width: number; height: number; data: Uint8ClampedArray }>;
  const { width, height, data } = await decode({ buffer: fixture("heic-iphone7.heic") });
  const raw = { width, height, channels: 4 as const };
  return new Uint8Array(await sharp(Buffer.from(data), { raw }).resize(320).jpeg().toBuffer());
}

/** The recorded judge's stated maximum, equal to its recorded cost. */
export const JUDGE_MAX_MICROUSD = 30;

export function memoryKeeper() {
  const items = new Map<string, { kind: MediaKind; bytes: Uint8Array }>();
  const keeper: Keeper = {
    keep: async (id, kind, bytes) => {
      items.set(id, { kind, bytes });
      return { id, kind, contentType: kind === "photo" ? "image/jpeg" : "audio/mp4" };
    },
    link: async (id) => ({ url: `https://files.example/${id}`, expiresInS: 300 }),
    erase: async (id) => void items.delete(id),
  };
  return { keeper, items };
}

export async function recordedDeps(scenario: string, overrides: Partial<DeskDeps> = {}) {
  const delta = recorded.scenarios[scenario];
  if (delta === undefined) throw new Error(`no recorded scenario ${scenario}`);
  const answers = {
    ...recorded.base,
    ...delta,
    findings: { ...recorded.base.findings, ...delta.findings },
  };
  const calls: string[] = [];
  const reports: unknown[] = [];
  const world = await generateKeyPair("EdDSA", { extractable: true });
  const forger = await generateKeyPair("EdDSA");
  const deskKey = await generateKeyPair("EdDSA", { extractable: true });
  const tickets = createTicketBook({
    worldKey: await exportJWK(world.publicKey),
    deskKey: await exportJWK(deskKey.privateKey),
  });
  const { keeper, items } = memoryKeeper();
  const deps: DeskDeps = {
    tickets,
    // Each recorded adapter states its recorded cost as its maximum.
    matcher: {
      ready: true,
      maxCostMicrousd: () => answers.match.costMicrousd,
      match: async () => (calls.push("matcher"), answers.match),
      report: async (match) => void reports.push(match),
    },
    classifier: {
      maxCostMicrousd: () => answers.classifyCostMicrousd,
      classify: async () => (
        calls.push("classifier"),
        { findings: answers.findings, costMicrousd: answers.classifyCostMicrousd }
      ),
    },
    describer: {
      maxCostMicrousd: () => answers.describe.costMicrousd,
      describe: async () => (calls.push("describer"), answers.describe),
    },
    transcriber: {
      maxCostMicrousd: () => answers.transcribe.costMicrousd,
      transcribe: async () => (calls.push("transcriber"), answers.transcribe),
    },
    decider: {
      maxCostMicrousd: () => JUDGE_MAX_MICROUSD,
      pick: async () => (calls.push("decider"), answers.judge),
    },
    keeper: {
      ...keeper,
      keep: async (id, kind, bytes) => (calls.push("keeper"), keeper.keep(id, kind, bytes)),
    },
    ledger: memoryLedger(),
    budgetMicrousd: 1_000_000,
    ...overrides,
  };

  type Key = Parameters<SignJWT["sign"]>[0];
  const sign = (claims: Record<string, unknown>, typ: string, key: Key) => {
    const iat = Math.floor(Date.now() / 1000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "EdDSA", typ })
      .setIssuer("wickerfold")
      .setAudience("clockgrove-media-desk")
      .setSubject("player-7")
      .setIssuedAt(iat)
      .setExpirationTime(iat + 300)
      .setJti(crypto.randomUUID())
      .sign(key);
  };
  const worldTicket = (ticket: { kind: MediaKind; mode: WorldMode; forged?: boolean }) =>
    sign(
      { kind: ticket.kind, mode: ticket.mode },
      "media-ticket+jwt",
      ticket.forged ? forger.privateKey : world.privateKey,
    );
  const worldRequest = (purpose: "link" | "erase", item: string) =>
    sign({ item }, `media-${purpose}+jwt`, world.privateKey);
  return { deps, calls, reports, items, tickets, worldTicket, worldRequest };
}

export const OWNER_TOKEN = "owner-token-for-recorded-journeys";

/** The recorded desk behind its HTTP server on port 0. */
export async function startDesk(scenario: string, overrides: Partial<DeskDeps> = {}) {
  const recordedSet = await recordedDeps(scenario, overrides);
  const desk = await createDesk(recordedSet.deps);
  const server = createDeskServer(desk, { ownerToken: OWNER_TOKEN });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  const send = async (kind: MediaKind, mode: WorldMode, bytes: Uint8Array) => {
    const ticket = await recordedSet.worldTicket({ kind, mode });
    const response = await fetch(`${url}/intake`, {
      method: "POST",
      headers: { authorization: `Bearer ${ticket}` },
      body: bytes.slice(),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  return { ...recordedSet, desk, url, close, send };
}
