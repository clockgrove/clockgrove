import { checkActFields } from "./play.js";
import { kind, text } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_order",
  commands: ["visitor.order", "visitor.question", "visitor.detain", "visitor.hear"],
  keyed: true,
  description: `Send a character here to do something elsewhere, or deal with one who was sent. \`send\`: \`characterId\` goes to \`place\` (a name or id) to \`find\` or \`take\` \`thing\`, or to \`tell\` the person \`thing\` your \`words\`; \`word\` is how you hear of it: they \`return\` (always, for a thing they take), or a \`runner\` or a \`letter\` comes. It takes world time, and you learn nothing before word reaches you: the look's \`orders\` says \`word: null\` until then, whatever became of it. \`hear\`: the word waiting for you here. \`question\`: ask \`characterId\` what errand they are on. \`detain\`: keep them from going on while you stay.${after}`,
  properties: {
    token: text,
    act: kind("send", "hear", "question", "detain"),
    characterId: text,
    place: text,
    task: kind("find", "take", "tell"),
    thing: text,
    words: text,
    word: kind("return", "runner", "letter"),
  },
  optional: ["characterId", "place", "task", "thing", "words", "word"],
  run(shared, { token, act, ...args }) {
    const { characterId, place, task, thing, words, word } = args;
    const send = ["characterId", "place", "task", "thing", "word"];
    if (task === "tell") send.push("words");
    checkActFields(act!, args, act === "send" ? send : act === "hear" ? [] : ["characterId"]);
    if (act === "hear") return shared.act(token!, act);
    if (act !== "send") return shared.act(token!, act!, { characterId });
    return shared.act(token!, "order", {
      characterId,
      place,
      task: { kind: task, objectId: thing, ...(words !== undefined && { text: words }) },
      word: word ?? "return",
    });
  },
});
