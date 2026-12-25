import { WRITING_LENGTH } from "@clockgrove/application";
import { text, ticket } from "./schema.js";
import { after, defineSharedTool } from "./shared-play.js";

defineSharedTool({
  name: "shared_write",
  commands: ["visitor.write"],
  keyed: true,
  description: `Write on a photo or recording that a player brought and you have in your hands: whoever views or plays it later reads your words with it. \`target\` is its id or name from shared_look, \`text\` at most ${WRITING_LENGTH} characters, checked like anything you say here. It can't be unwritten; a thing holds five writings.${after}`,
  properties: {
    token: text,
    target: text,
    text: { type: "string", minLength: 1, maxLength: WRITING_LENGTH },
    ticket,
  },
  optional: ["ticket"],
  run: (shared, args) =>
    shared.act(args.token!, "write", { target: args.target, text: args.text }, args.ticket),
});
