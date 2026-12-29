import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { decodePrivateGameAnswer, type PrivateGameAnswer } from "@clockgrove/client";
import { openBlobStore } from "@clockgrove/grovestore";
import type { PreparedCall } from "@clockgrove/media-factory/adapters/assetgrove.js";
import {
  type AssetgroveMakerConfig,
  assetgroveMaker,
} from "@clockgrove/media-factory/adapters/assetgrove.js";
import { sceneLayout } from "@clockgrove/media-factory/picture/draw.js";
import {
  createPaintings,
  createPictures,
  DARK_SVG,
  readLook,
} from "@clockgrove/media-factory/picture/index.js";
import type { MakeRequest, Maker } from "@clockgrove/media-factory/ports.js";
import { decodeJwt } from "jose";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { createDesk, type DeskDeps } from "../src/desk.js";
import { groveShelf } from "../src/keep.js";
import { createDeskServer } from "../src/server.js";
import { MediaDeskPictures } from "./media-pictures.js";
import { OWNER_TOKEN, recordedDeps } from "./recorded.js";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
// A cave game: a look by lantern light with two coins and 7 of 10 left in the lantern, the same
// moment again, the next cave, then two dark places; and a market with another visitor there.
const fixture = JSON.parse(await readFile(here("fixtures/painting/answers.json"), "utf8"));
const cave = (fixture.cave as unknown[]).map((answer) => decodePrivateGameAnswer(answer));
const [market] = (fixture.shared as unknown[]).map((answer) => decodePrivateGameAnswer(answer));
const readings = fixture.readings as Record<
  "board" | "cave" | "caveMisread" | "caveCantTell" | "batHall" | "market",
  string
>;
const painting = Buffer.from(fixture.painting.media.base64, "base64");
const PAINTER = "openai/gpt-image-2.6-sunburst";
const routes = {
  painter: { model: PAINTER, maxCostMicrousd: 60_000 },
  sound: { model: "elevenlabs/eleven-text-to-sound-v3", maxCostMicrousd: 20_000 },
  reader: { maxCostMicrousd: 5_000 },
};
const MARK = "trainedAlgorithmicMedia";
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const look = async (style: string) => readLook(here(`fixtures/pictures/${style}/picture`));

/** Assetgrove's own provider on recorded answers; the reader reads `queue` in order. */
async function paintingDesk(
  queue: string[],
  options: { budget?: number; image?: () => Promise<never> } = {},
) {
  const calls: PreparedCall[] = [];
  const requests: MakeRequest[] = [];
  const provider: AssetgroveMakerConfig["provider"] = async (call) => {
    calls.push(call);
    if (call.operation === "vision")
      return { requestId: "read", costUsd: 0.002, text: queue.shift() ?? "null" };
    if (options.image) return options.image();
    return {
      requestId: "paint",
      costUsd: 0.04,
      media: { mediaType: "image/png", bytes: painting },
    };
  };
  const library = assetgroveMaker({ ...routes, provider });
  const maker: Maker = {
    ...library,
    make: (request, o) => (requests.push(request), library.make(request, o)),
  };
  const set = await recordedDeps("clear", {
    maker,
    sweepEveryMs: 0,
    ...(options.budget === undefined ? {} : { budgetMicrousd: options.budget }),
  } satisfies Partial<DeskDeps>);
  const desk = await createDesk(set.deps);
  const shelf = groveShelf(
    await openBlobStore(`file://${await mkdtemp(join(tmpdir(), "paintings-"))}`),
  );
  return { ...set, desk, shelf, calls, requests };
}
const holder = { world: "world-1", holder: "member-1" };
const signal = () => new AbortController().signal;
const ops = (calls: PreparedCall[]) => calls.map((call) => call.operation);

describe("a look around brings a checked painting", () => {
  it("paints a look, draws a move and an unchanged return, keeps the moment, and shows one dark picture", async () => {
    const set = await paintingDesk([
      readings.board,
      readings.cave,
      readings.batHall,
      readings.market,
    ]);
    const ink = await look("ink");
    const paintings = createPaintings({ desk: set.desk, look: ink, shelf: set.shelf });
    const server = createDeskServer(set.desk, {
      ownerToken: OWNER_TOKEN,
      pictures: createPictures(ink),
      paintings,
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const pass = await set.worldPass("picture");
    const client = new MediaDeskPictures({ deskUrl: url });
    client.useSettings({ media: { picture: { allowed: true } }, mediaPass: pass } as never);
    const [first, same, next, pit, well] = cave as [PrivateGameAnswer, ...PrivateGameAnswer[]];

    const move = client.turn(next as PrivateGameAnswer, first);
    expect(move.answer).toBe(next);
    expect(await move.picture).toEqual({
      svg: expect.stringMatching(/^<svg /u),
      alt: expect.any(String),
    });
    expect(set.calls).toEqual([]);

    // The words come back at once; the painting follows, read on a drawn board first.
    const looked = client.turn(first, undefined, "look");
    expect(looked.answer).toBe(first);
    const painted = (await looked.picture) as {
      type: string;
      image: string;
      alt: string;
      madeBy: string;
    };
    expect(painted).toMatchObject({
      type: "image/png",
      madeBy: "ai",
      alt: expect.stringMatching(/^Made by AI\. /u),
    });
    expect(Buffer.from(painted.image, "base64").includes(MARK)).toBe(true);
    expect(ops(set.calls)).toEqual(["vision", "image", "vision"]);

    // The same moment again is the stored painting; an unchanged return and the dark cost nothing.
    expect(await client.turn(first, undefined, "look").picture).toEqual(painted);
    expect(await client.turn(same as PrivateGameAnswer, first, "return").picture).toMatchObject({
      svg: expect.any(String),
    });
    const dark = [
      await client.turn(pit as PrivateGameAnswer, next, "look").picture,
      await client.turn(well as PrivateGameAnswer, pit, "look").picture,
    ];
    expect(dark).toEqual([
      { svg: DARK_SVG, alt: "It is dark." },
      { svg: DARK_SVG, alt: "It is dark." },
    ]);
    expect(set.calls).toHaveLength(3);

    // After days away: a strip of the visitor's own answers, each checked, the dark one dark.
    expect(
      await client.strip([first, next as PrivateGameAnswer], { awayMs: 3_600_000 }),
    ).toBeNull();
    const strip = await client.strip([first, next as PrivateGameAnswer, pit as PrivateGameAnswer], {
      awayMs: 3 * 86_400_000,
    });
    expect(strip?.map((panel) => ("madeBy" in panel ? "painted" : panel.alt))).toEqual([
      "painted",
      "painted",
      "It is dark.",
    ]);
    expect(ops(set.calls)).toEqual(["vision", "image", "vision", "image", "vision"]);
    const strips = (body: unknown) =>
      fetch(`${url}/strips`, {
        method: "POST",
        headers: { authorization: `Bearer ${pass}` },
        body: JSON.stringify(body),
      }).then((r) => r.status);
    expect(await strips({ panels: Array(7).fill(fixture.cave[0]) })).toBe(400);
    expect(await strips({ panels: [fixture.cave[2], fixture.cave[0]] })).toBe(400);
    expect(await strips({ panels: [fixture.cave[0], fixture.shared[0]] })).toBe(400);

    // A shared world's board is painted the same way.
    expect(await client.turn(market as PrivateGameAnswer, undefined, "look").picture).toMatchObject(
      { madeBy: "ai" },
    );
    const counts = await fetch(`${url}/owner/counts`, {
      headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    });
    expect(((await counts.json()) as { paintings: unknown }).paintings).toEqual([
      { world: decodeJwt(pass).iss, model: PAINTER, passed: 3, failed: 0 },
    ]);
    // Paintings and readings spent from the owner's one budget: 3 × 40,000 and 4 × 2,000 µUSD.
    expect(set.desk.counts().spentMicrousd).toBe(128_000);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("asks with the facts apart from the style, from the drawn picture and the look's pieces only", async () => {
    const asked = async (style: string) => {
      const set = await paintingDesk([readings.board, readings.cave, readings.batHall]);
      const chosen = await look(style);
      const paintings = createPaintings({ desk: set.desk, look: chosen, shelf: set.shelf });
      await paintings.paint(holder, { answer: fixture.cave[0], asked: "look" }, signal());
      await paintings.paint(
        holder,
        { answer: fixture.cave[2], before: fixture.cave[0], asked: "look" },
        signal(),
      );
      return { requests: set.requests, look: chosen };
    };
    const [ink, chalk] = [await asked("ink"), await asked("chalk")];
    expect(ink.requests.map((r) => r.prompt)).toEqual(chalk.requests.map((r) => r.prompt));
    expect([ink.requests[0]?.style, chalk.requests[0]?.style]).toEqual([
      ink.look?.style,
      chalk.look?.style,
    ]);
    const prompt = ink.requests[0]?.prompt ?? "";
    for (const fact of [
      "by lantern light",
      '"Long cave"',
      '"Bat hall"',
      '"Coin", painted once with the number 2',
      '"Rope"',
    ])
      expect(prompt).toContain(fact);
    expect(prompt).not.toMatch(/"Lantern"|gauge|carried|band/u);
    expect(ink.requests[1]?.prompt).not.toMatch(/"Coin"|"Lantern"|gauge|carried|band/u);
    // The painter letters whatever marks a name is written between.
    expect(prompt).not.toMatch(/[«»]/u);
    expect(prompt).not.toContain(ink.look?.style.slice(0, 20));
    const rope = { name: "Rope", piece: "thing" };
    const rooms = [
      {
        place: "Long cave",
        ways: ["Bat hall"],
        things: [{ name: "Coin", piece: "thing", count: 2 }, rope],
      },
      { place: "Bat hall", ways: ["Long cave"], things: [rope] },
    ];
    for (const [index, room] of rooms.entries()) {
      const svg = sceneLayout({ ...room, light: "lantern", people: [] }, ink.look);
      const layout = new Uint8Array(await sharp(Buffer.from(svg)).png().toBuffer());
      const references = ink.requests[index]?.references ?? [];
      expect(references[0]).toMatchObject({ role: "layout" });
      expect(sha(references[0]?.bytes ?? new Uint8Array())).toBe(sha(layout));
      expect(
        references.slice(1).every((r) => r.role === "piece" && ink.look?.pieces.has(r.label ?? "")),
      ).toBe(true);
      // Never an earlier painting: no reference carries a painting's bytes or its AI mark.
      expect(
        references.some(
          (r) => sha(r.bytes) === sha(painting) || Buffer.from(r.bytes).includes(MARK),
        ),
      ).toBe(false);
    }
  });

  it("gives way to the drawn picture on a misreading, a can't-tell, a failure, a slow painting or the budget", async () => {
    const ink = await look("ink");
    const drawn = createPictures(ink).picture(fixture.cave[0]);
    const tried = async (
      queue: string[],
      options: Parameters<typeof paintingDesk>[1] = {},
      deadlineMs?: number,
    ) => {
      const set = await paintingDesk(queue, options);
      const paintings = createPaintings({
        desk: set.desk,
        look: ink,
        shelf: set.shelf,
        ...(deadlineMs ? { deadlineMs } : {}),
      });
      const shown = await paintings.paint(
        holder,
        { answer: fixture.cave[0], asked: "look" },
        signal(),
      );
      return { shown, set };
    };
    const misread = await tried([readings.board, readings.caveMisread]);
    expect(misread.shown).toMatchObject({
      painted: false,
      why: "mismatch",
      svg: typeof drawn === "string" ? "" : drawn.svg,
    });
    expect((await tried([readings.board, readings.caveCantTell])).shown).toMatchObject({
      why: "cant-tell",
    });
    expect((await tried([readings.caveMisread])).shown).toMatchObject({ why: "unqualified" });
    const refused = await tried([readings.board], {
      image: () => Promise.reject(new Error("refused")),
    });
    expect(refused.shown).toMatchObject({ why: "failed" });
    const slow = await tried(
      [readings.board],
      { image: () => new Promise<never>(() => undefined) },
      200,
    );
    expect(slow.shown).toMatchObject({ why: "timeout" });
    const poor = await tried([readings.board], { budget: 30_000 });
    expect(poor.shown).toMatchObject({ why: "budget" });
    expect(ops(poor.set.calls)).toEqual(["vision"]);
    for (const { set } of [misread, refused, slow])
      expect(set.desk.counts().paintings).toEqual([
        { world: "world-1", model: PAINTER, passed: 0, failed: 1 },
      ]);

    // A newer look from the same visitor drops the one under way: a turn gets one picture.
    const set = await paintingDesk([readings.board, readings.cave]);
    const paintings = createPaintings({ desk: set.desk, look: ink, shelf: set.shelf });
    const older = paintings.paint(holder, { answer: fixture.cave[0], asked: "look" }, signal());
    const newer = paintings.paint(holder, { answer: fixture.cave[0], asked: "look" }, signal());
    expect([await older, await newer]).toMatchObject(["superseded", { painted: true }]);
  });

  it("tries the reader on the desk's own board, and keeps the dark dark on an unchanged return", async () => {
    // The first request after a start is a shared world's market; the board is still the desk's.
    const set = await paintingDesk([readings.board, readings.market]);
    const paintings = createPaintings({
      desk: set.desk,
      look: await look("ink"),
      shelf: set.shelf,
    });
    expect(
      await paintings.paint(holder, { answer: fixture.shared[0], asked: "look" }, signal()),
    ).toMatchObject({ painted: true });
    const well = fixture.cave[4];
    expect(
      await paintings.paint(holder, { answer: well, before: well, asked: "return" }, signal()),
    ).toEqual({
      painted: false,
      type: "image/svg+xml",
      svg: DARK_SVG,
      alt: "It is dark.",
      why: "dark",
    });
    expect(ops(set.calls)).toEqual(["vision", "image", "vision"]);
  });
});
