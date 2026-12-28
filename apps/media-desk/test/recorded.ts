// Recorded adapters, a memory keeper and a world signer, so journeys run the desk offline.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { ShadowModelOutcome } from "@clockgrove/application";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import sharp from "sharp";
import { createDesk, type DeskDeps } from "../src/desk.js";
import { memoryLedger } from "../src/ledger.js";
import type {
  ImageFindings,
  ItemOrigin,
  Keeper,
  MediaFilters,
  MediaKeep,
  MediaKind,
  WorldMode,
} from "@clockgrove/media-factory/ports.js";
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

/**
 * The store in memory: `items` holds everything in it, held and kept, so a test that scans it sees
 * what any place still holds. `clock` dates each write, as a store does when it commits.
 */
export function memoryKeeper(clock: () => number = Date.now) {
  const items = new Map<
    string,
    {
      kind: MediaKind;
      bytes: Uint8Array;
      at: number;
      finished: boolean;
      origin?: ItemOrigin | undefined;
    }
  >();
  const keeper: Keeper = {
    keep: async (id, kind, bytes, origin) => {
      items.set(id, { kind, bytes, at: clock(), finished: false, origin });
      return { id, kind, contentType: kind === "photo" ? "image/jpeg" : "audio/mp4" };
    },
    // A conditional commit: only what is still held is finished.
    finish: async (id) => {
      const item = items.get(id);
      if (item === undefined) throw new Error(`nothing held under ${id}`);
      item.finished = true;
    },
    eraseHeld: async (id) => {
      if (items.get(id)?.finished === false) items.delete(id);
    },
    list: async () =>
      [...items].filter(([, item]) => !item.finished).map(([id, { at }]) => ({ id, at })),
    origin: async (id) => {
      const item = items.get(id);
      return item?.finished ? (item.origin ?? "unknown") : undefined;
    },
    has: async (id) => items.get(id)?.finished === true,
    read: async (id) => {
      const item = items.get(id);
      if (!item?.finished) return undefined;
      const bytes = new Response(item.bytes.slice()).body!;
      const contentType = item.kind === "photo" ? "image/jpeg" : "audio/mp4";
      return { contentType, size: item.bytes.length, bytes };
    },
    erase: async (id) => void items.delete(id),
  };
  return { keeper, items };
}

export async function recordedDeps(
  scenario: string,
  overrides: Partial<DeskDeps> = {},
  ticketNow = Date.now,
) {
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
  const worldKey = await exportJWK(world.publicKey);
  const deskPrivateKey = await exportJWK(deskKey.privateKey);
  const tickets = createTicketBook({ worldKey, deskKey: deskPrivateKey, now: ticketNow });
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
      keep: async (id, kind, bytes, origin) => (
        calls.push("keeper"), keeper.keep(id, kind, bytes, origin)
      ),
    },
    ledger: memoryLedger(),
    budgetMicrousd: 1_000_000,
    ...overrides,
  };

  type Key = Parameters<SignJWT["sign"]>[0];
  const sign = (
    claims: Record<string, unknown>,
    typ: string,
    key: Key,
    sender = "player-7",
    world = "wickerfold",
  ) => {
    const iat = Math.floor(Date.now() / 1000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: "EdDSA", typ })
      .setIssuer(world)
      .setAudience("clockgrove-media-desk")
      .setSubject(sender)
      .setIssuedAt(iat)
      .setExpirationTime(iat + 300)
      .setJti(crypto.randomUUID())
      .sign(key);
  };
  const worldTicket = (ticket: {
    kind: MediaKind;
    mode: WorldMode;
    /** `null`: a ticket that says nothing of what may be kept. */
    keep?: MediaKeep | null;
    /** The author's filters; all off by default. */
    filters?: MediaFilters;
    forged?: boolean;
  }) =>
    sign(
      {
        kind: ticket.kind,
        mode: ticket.mode,
        ...(ticket.keep === null ? {} : { keep: ticket.keep ?? "file" }),
        filters: ticket.filters ?? { violence: false, hate: false, words: null },
      },
      "media-intake+jwt",
      ticket.forged ? forger.privateKey : world.privateKey,
    );
  const worldRequest = (purpose: "file" | "erase" | "asset", item: string, from?: string) =>
    sign({ item }, `media-${purpose}+jwt`, world.privateKey, undefined, from);
  /** The world asks which of its items the desk no longer keeps. */
  const compareRequest = (forged = false) =>
    sign({}, "media-compare+jwt", forged ? forger.privateKey : world.privateKey);
  /** The world asks what the desk answered `sender`'s file on the intake request `jti`. */
  const answerRequest = (upload: string, sender?: string, forged = false) =>
    sign({ upload }, "media-answer+jwt", forged ? forger.privateKey : world.privateKey, sender);
  /** The world's pass for the kinds a Settings read allowed, as the world signs it. */
  const worldPass = (media: string, sender?: string) =>
    sign({ media }, "media-pass+jwt", world.privateKey, sender);
  return {
    deps,
    calls,
    reports,
    items,
    tickets,
    worldTicket,
    worldRequest,
    answerRequest,
    compareRequest,
    worldPass,
    worldKey,
    worldSigningKey: await exportJWK(world.privateKey),
    deskKey: deskPrivateKey,
  };
}

export const OWNER_TOKEN = "owner-token-for-recorded-journeys";

/** The recorded desk behind its HTTP server on port 0. */
export async function startDesk(
  scenario: string,
  overrides: Partial<DeskDeps> = {},
  ticketNow = Date.now,
) {
  const recordedSet = await recordedDeps(scenario, overrides, ticketNow);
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

/**
 * The recording with an edit list put in its one track: each edit is [segment duration in the
 * movie's clock, media time in the track's clock, rate as 16.16, 1 by default]. The sample's
 * `moov` follows its `mdat`, so no chunk offset moves.
 */
export function withEdits(
  m4a: Uint8Array,
  edits: readonly (readonly number[])[],
  /** `count`: the entry count the list declares; `dropBytes`: bytes cut from the list's end. */
  malformed: { readonly count?: number; readonly dropBytes?: number } = {},
): Uint8Array {
  const view = new DataView(m4a.buffer, m4a.byteOffset, m4a.byteLength);
  const name = (at: number) => Buffer.from(m4a.subarray(at + 4, at + 8)).toString("latin1");
  // A size of 1 means a 64-bit size follows, as the sample's `mdat` has.
  const size = (at: number) =>
    view.getUint32(at) === 1 ? Number(view.getBigUint64(at + 8)) : view.getUint32(at);
  const find = (start: number, end: number, wanted: string) => {
    for (let at = start; at < end; at += size(at)) if (name(at) === wanted) return at;
    throw new Error(`no ${wanted}`);
  };
  const moov = find(0, m4a.length, "moov");
  const trak = find(moov + 8, moov + view.getUint32(moov), "trak");
  const tkhd = find(trak + 8, trak + view.getUint32(trak), "tkhd");
  const insertAt = tkhd + view.getUint32(tkhd);
  const elstSize = 16 + 12 * edits.length - (malformed.dropBytes ?? 0);
  const edts = new Uint8Array(8 + elstSize);
  const out = new DataView(edts.buffer);
  out.setUint32(0, edts.length);
  edts.set(new TextEncoder().encode("edts"), 4);
  out.setUint32(8, elstSize);
  edts.set(new TextEncoder().encode("elst"), 12);
  out.setUint32(20, malformed.count ?? edits.length);
  const entries = new Uint8Array(12 * edits.length);
  const entryView = new DataView(entries.buffer);
  edits.forEach(([segment = 0, mediaTime = 0, rate = 0x10000], index) => {
    entryView.setUint32(index * 12, segment);
    entryView.setInt32(4 + index * 12, mediaTime);
    entryView.setInt32(8 + index * 12, rate);
  });
  edts.set(entries.subarray(0, elstSize - 16), 24);
  const result = new Uint8Array(m4a.length + edts.length);
  result.set(m4a.subarray(0, insertAt));
  result.set(edts, insertAt);
  result.set(m4a.subarray(insertAt), insertAt + edts.length);
  const grown = new DataView(result.buffer);
  for (const box of [moov, trak]) grown.setUint32(box, view.getUint32(box) + edts.length);
  return result;
}
