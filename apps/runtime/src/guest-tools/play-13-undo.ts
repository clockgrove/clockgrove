import { definePlayTool, refuse } from "./play.js";
import { sharedRun } from "./played-acts.js";
import { FILE_WORDS, kind, text } from "./schema.js";

definePlayTool({
  name: "play_undo",
  destructive: true,
  keyed: true,
  commands: ["visitor.commons"],
  description:
    "Take back the player's last act, while `may.undo` is true: the world goes back to just before it, for everyone in it. Do it only when the player asks. If others have acted since or hold seats in a sealed round, the outcome is refused as `agreement-needed`, and each of them must agree first: `waiting` omits those needed only for sealed orders. A yes covers further edits until settlement. Until then every look shows it as `undo`, with its undoId, who asks (`askedBy`, left out for sealed orders or a seated asker) and whether this player's word is needed (`needsYou`). Ask that player, then pass the undoId with answer `agree` or `decline`, whatever their own `may.undo` says; the last yes takes the act back, and one no ends the question. `undone` in the outcome says how many acts went, excluding sealed edits. Undoing an edit clears the order. In a private world, pass point `save` to save or `return` to go back. If asked to replace a save, get the player's yes before passing answer `replace` with the undoId. Every player must agree to a return (`undo.saved`)." +
    FILE_WORDS,
  properties: {
    token: text,
    undoId: text,
    answer: kind("agree", "decline", "replace"),
    point: kind("save", "return"),
  },
  optional: ["undoId", "answer", "point"],
  run(shared, { token, undoId, answer, point }, context) {
    if (point !== undefined) {
      if (answer !== undefined || undoId !== undefined)
        throw refuse("Ask for a point or answer a question separately.");
      return sharedRun("shared_commons")(shared, { kind: `undo-${point}`, token }, context);
    }
    if ((undoId === undefined) !== (answer === undefined))
      throw refuse(
        "Pass undoId and answer together, or neither to take back the player's own act.",
      );
    const act = answer === undefined ? { kind: "undo" } : { kind: `undo-${answer}`, undoId };
    return sharedRun("shared_commons")(shared, { ...act, token }, context);
  },
});
