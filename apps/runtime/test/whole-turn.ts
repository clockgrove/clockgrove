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

export async function wholeTool(
  content: Body[],
  args: Body,
  read: (args: Body) => Promise<Body[]>,
) {
  const [first, ...blocks] = content;
  const { clip } = JSON.parse(first!.text);
  if (!clip?.startsWith("turn-") || args.clip) return content;
  const all = await wholeTurn({ clip, content: blocks }, async (id) => {
    const [value, ...more] = await read({ token: args.token, presents: args.presents, clip: id });
    return { clip: JSON.parse(value!.text).clip, content: more };
  });
  return [first!, ...all];
}
