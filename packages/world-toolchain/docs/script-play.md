# Play a pack in a test

Install `clockgrove` in your project and save this as `climb.mts` beside the
`lighthouse` pack directory. Run `node climb.mts` on Node 24 or newer. Substitute
your own exits and expected results for this two-step climb to the lantern.

```ts
import { play } from "clockgrove/play";

const game = await play("./lighthouse");
const north = game.current.acts.find(a => a.terms.exit === "north" && a.kind === "move");
if (!north) throw Error("Missing exit");
const gallery = await game.act(north);
if (gallery.score !== 1 || gallery.points[0]?.id !== "charts") throw Error("Missing charts");
const top = await game.act("go up");
if (top.ending?.result !== "win" || !top.messages.includes("You made it.")) throw Error("No win");
if ((await game.undo()).place?.name !== "Chart gallery") throw Error("Wrong room");
if (game.startOver().score !== 0) throw Error("Score survived restart");
```

Choose a game with `play(directory, { game: "climb" })`. The default is the first
game. Await one act at a time. A scripted act automatically confirms a warning once on the same revision. Use an object from the current menu, its `says`
line, a unique act kind, an exit name, `go north` or an encounter label.
Use `say Hello` or `emote smiles` for speech and gestures.
A failed act returns `refusal.code` and `refusal.reason` and leaves `current`
unchanged. Await `game.undo()` to restore up to a hundred previous turns. Paid hints, points marked `undo: "kept"` and kept stance closures survive undo. Restart restores the
opening, including any arrival responses. Time is simulation milliseconds. An independent clock advances to the end of each act.
Each point gives its id, worth and the words explaining it. The ending includes the
result, the closing line and the declared explanation when present.

For a resident decision, pass the point id and either the choice id or its
label, as in `await game.act("Corner the keeper", { corner: "Stay quiet" })`.
For arrival use `play(directory, { choices: { welcome: "bluff" } })`.
The pack's fallback applies to missing, ambiguous or unavailable choices.
Only witnessed encounters produce decisions. The author's `decisions` list
reports the choice and its source separately from the player's `messages`.
