import { resolve } from "node:path";
import { runMedia } from "../../../apps/media-factory/runner.mjs";
import { turnSnapshot } from "../../../apps/runtime/src/turn-radio.ts";
import { pictureSettings } from "../../../infra/media-factory.ts";
import { decodeAnswer } from "../../client/src/index.ts";
import {
  DEFAULT_READER,
  PAINTING_RECIPE,
  painterIdentity,
  paintingKey,
  paintingScene,
} from "../../contracts/src/painting.ts";
import { newcomerTurns } from "../../kernel/src/visitor/living-turn.ts";
import { replayLooks } from "./golden.mjs";
import { resolveMediaFactory } from "./media-factory.mjs";
import { readPaintings, reportPaintings, savePainting } from "./shipped-scenes.mjs";
import { findVisitorPack, visitorPack } from "./visitor-pack.ts";

/** @typedef {import("../../contracts/src/painting.ts").PaintingScene} Scene */
/** @typedef {{answer:ReturnType<typeof decodeAnswer>,scene:Scene,spaceId?:string}} Candidate */

/** @param {string} pack @param {ReturnType<typeof pictureSettings>} settings @param {import("../../contracts/src/painting.ts").PainterIdentity} painter @param {string} [script]
 * @param {{launcher?:string, log?:typeof console.log, allowNoVisitors?:boolean, onReplayFailure?:()=>void}} [options] */
export async function collectScenes(
  pack,
  settings,
  painter,
  script,
  { launcher, log = console.log, allowNoVisitors, onReplayFailure } = {},
) {
  /** @type {Map<string,Candidate>} */
  const scenes = new Map();
  /** @param {unknown} raw @param {string} [spaceId] */
  async function add(raw, spaceId) {
    const answer = decodeAnswer(JSON.parse(JSON.stringify(raw)));
    const scene = paintingScene(answer, settings, "shipped");
    if (!scene) {
      if (spaceId) log(spaceId, "dark for a newcomer");
      return;
    }
    const key = await paintingKey(scene, settings.pictureLookDigest, painter);
    if (!scenes.has(key)) scenes.set(key, { scene, answer, ...(spaceId && { spaceId }) });
    return key;
  }
  const visitor = allowNoVisitors ? await findVisitorPack(pack) : await visitorPack(pack);
  if (!visitor) return scenes;
  const { state, policy } = visitor;
  for (const turn of newcomerTurns(state, policy)) {
    if (turn.ok) await add(turn.answer, turn.spaceId);
    else log(turn.spaceId, turn.reason);
  }
  const recorded = new Set();
  await replayLooks(
    pack,
    async (result) => {
      if (!result?.look || result.look.light === "dark") return;
      const snapshot = turnSnapshot(result);
      if (!snapshot) return;
      const key = await add({
        gameId: "replay",
        guestId: "scene-newcomer",
        turn: 0,
        score: 0,
        outcome: "playing",
        ...snapshot.view,
      });
      if (key && !recorded.has(key)) {
        log("Recorded look", key);
        recorded.add(key);
      }
    },
    script,
    launcher,
  ).catch(onReplayFailure);
  return scenes;
}

/** @typedef {import("zod").infer<typeof import("../../../infra/media-factory.ts").factorySettings>} Settings */
/** @param {string} pack @param {number} limit @param {Omit<Settings,"paid">} art @param {NonNullable<Settings["paid"]>["making"]} making
 * @param {string|undefined} repaint @param {string|undefined} script */
export async function paintScenes(pack, limit, art, making, repaint, script) {
  const folder = resolve("picture/scenes");
  let spent = 0;
  let uncertain = "";
  try {
    const paintings = await readPaintings(folder);
    const settings = pictureSettings(art.look, art.files);
    if (!making.painter || !making.reader)
      throw new Error("Configure painter and reader to paint scenes.");
    const painter = painterIdentity(making.painter);
    const scenes = await collectScenes(pack, settings, painter, script);
    reportPaintings(paintings, scenes, settings.pictureLookDigest, painter);
    const selected = [...scenes].filter(
      ([key, { scene, spaceId }]) =>
        repaint === undefined ||
        key === repaint ||
        (spaceId && (spaceId === repaint || scene.place === repaint)),
    );
    if (repaint !== undefined && selected.length !== 1)
      throw new Error("Use a unique newcomer place or scene key: " + repaint);
    let executable;
    for (const [key, { answer, scene }] of selected) {
      const label = scene.place + " " + key;
      const previous = paintings.get(key);
      if (previous && repaint === undefined) {
        console.log(label, "already painted");
        continue;
      }
      if (spent === limit) {
        console.log(label, "limit");
        continue;
      }
      const gatewayKey = process.env.AI_GATEWAY_API_KEY?.trim();
      if (!gatewayKey) throw new Error("Provide AI_GATEWAY_API_KEY");
      executable ??= await resolveMediaFactory(resolve(import.meta.dirname, "../package.json"));
      if (!answer.look.ok) continue;
      // The factory uses destination when present. Ship exactly the lettering in the key.
      const look = {
        ...answer.look,
        exits: answer.look.exits.map((exit) => ({ ...exit, destination: exit.name })),
      };
      const body = {
        ...art,
        answer: { ...answer, look },
        making,
        limitMicrousd: limit - spent,
        living: true,
        retryReading: false,
      };
      uncertain = label;
      const output = await runMedia("paint", Buffer.from(JSON.stringify(body) + "\n"), {
        gatewayKey,
        executable,
      });
      const end = output.indexOf(10);
      const result = JSON.parse(output.subarray(0, end).toString());
      const bill = result.spentMicrousd;
      if (!Number.isSafeInteger(bill) || bill < 0 || bill > limit - spent)
        throw new Error("Missing or invalid painting bill");
      spent += bill;
      uncertain = "";
      const bytes = output.subarray(end + 1);
      if (result.painted !== true || !bytes.length) {
        console.log(
          label,
          (result.checkFailure ?? result.why) === "budget" ? "limit" : "failed its check",
        );
        continue;
      }
      await savePainting(
        folder,
        key,
        {
          scene,
          recipe: PAINTING_RECIPE,
          pictureLookDigest: settings.pictureLookDigest,
          painter,
          reader: result.reader ?? making.reader.model ?? DEFAULT_READER,
          spentMicrousd: bill,
          type: result.type,
          alt: result.alt,
        },
        bytes,
        previous,
      );
      console.log(label, "saved");
    }
  } catch (error) {
    if (uncertain) throw new Error(uncertain + " failed its check. Keep the full limit reserved.");
    throw error;
  } finally {
    console.log("Spent", uncertain ? "unknown" : spent, "micro-USD");
  }
}
