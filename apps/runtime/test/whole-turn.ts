import { expect } from "vitest";
import type { Body } from "./lighthouse-world.js";

export type Answer = { clip?: string; content: Body[] };

/** Only a lookup is repeatable. Keep the action's words, replacing its final pending notice. */
export async function wholeTurn(first: Answer, read: (clip: string) => Promise<Answer>) {
  const { clip, content } = first;
  if (!clip) return content;
  expect(clip).toMatch(/^turn-[a-f0-9]{32}$/u);
  expect(content.at(-1)?.text).toContain(clip);
  let late: Answer;
  await expect
    .poll(async () => {
      late = await read(clip);
      return late.clip;
    })
    .toBeUndefined();
  const inline = content.slice(0, -1);
  // Only the unfinished forms are kept. A sound can have beaten the picture.
  const audio = inline.findIndex((block) => block.type === "audio");
  const at = audio < 0 ? inline.length : audio - 1;
  return [...inline.slice(0, at), ...late!.content, ...inline.slice(at)];
}

export async function readyClip(clip: string, sql: (statement: string) => Promise<string>) {
  // Rendering time must not determine how many of the guest's 60 MCP
  // exchanges per minute this journey spends (db/schema/12_mcp.sql).
  expect(clip).toMatch(/^(?:turn-[a-f0-9]{32}|[a-f0-9]{64})$/u);
  const ready = clip.startsWith("turn-")
    ? `SELECT count(*) FROM clockgrove.turn_media WHERE clip='${clip}' AND content IS NOT NULL`
    : `SELECT count(*) FROM clockgrove.world_media WHERE moment='${clip}' AND NOT pending AND NOT superseded`;
  await expect.poll(() => sql(ready)).toBe("1");
}

export async function wholeTool(
  content: Body[],
  args: Body,
  read: (args: Body) => Promise<Body[]>,
  sql?: (statement: string) => Promise<string>,
) {
  const [first, ...blocks] = content;
  const { clip } = JSON.parse(first!.text);
  if (!clip?.startsWith("turn-") || args.clip) return content;
  if (sql) await readyClip(clip, sql);
  const all = await wholeTurn({ clip, content: blocks }, async (id) => {
    const [value, ...more] = await read({ token: args.token, presents: args.presents, clip: id });
    return { clip: JSON.parse(value!.text).clip, content: more };
  });
  return [first!, ...all];
}

/** A radio clip carries only sound. Both guest harnesses read it as the
 * original listener and keep the action's result for the caller. */
export async function collectRadio(
  call: (name: string, args: Body) => Promise<Body>,
  token: string,
  clip?: string,
) {
  if (!clip) return;
  expect(clip).toMatch(/^[a-f0-9]{64}$/u);
  await expect
    .poll(async () => {
      const reply = await call("play_look", { token, clip, presents: "sound" });
      return (reply.value ?? reply).clip;
    })
    .toBeUndefined();
}
