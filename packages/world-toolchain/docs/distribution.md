# World toolchain distribution

`release/pack.mjs` bundles existing brief and pack commands with esbuild, plus production and test
variants of the web game target. It stages a publishable manifest, README, MIT licence, executable
CLI files and browser assets in a temporary directory. It writes one npm tarball and SHA-256
sidecar to the caller's output directory, then removes staging. The packed manifest records the
exact source Git revision as `clockgroveRevision`. It declares scene protocol 1
in `clockgroveProtocolVersion`. The scene projection has a separate version.

The CLI pins `@clockgrove/media-factory` in `clockgroveMediaVersion`. With `PLAYER_MEDIA`,
`WORLD_MEDIA` or `--media-file` enabled, world dev checks the project installation first.
Player file checks and picture and sound jobs use the same command. If absent, npm installs it
under `$XDG_CACHE_HOME/clockgrove/media/<revision>/<version>` (default cache `~/.cache`).
It must match both version and revision. Clear the cache by deleting that directory.

Consumers pin the version. Exported `./clockgrove` and `./web` resolve to executable files; callers
launch them with their own Node executable rather than finding Clockgrove on PATH. Brief and pack
commands retain the simulator CLI envelope and refusal paths. Runtime commands stay out.

The installed `clockgrove` executable accepts `brief check --brief <file>` to validate a
[world brief](../../simulator/docs/world-brief.md), `pack from-brief --brief <file> --out <directory>`
to generate editable source and `pack build --pack <directory> --out <artifact>` to compile it.

`clockgrove pack from-text --brief <draft.json> --out <dir>` accepts a pack `id`, a complete
[visitor policy](../../world-pack-sdk/docs/visitors.md) in `policy`, `placements` mapping each
entity ID to its starting space ID and `presentation` with a nonempty narrator `voice` and
allowed `media` (an array containing `text` and optionally `image` or `audio`). Each entity
has its own archetype named `<entity-id>-kind`. An entity with a `manner` becomes an interpreted character.
Movable objects get containment. Tools and targets get a nonbreaking 500 g wooden body
for use, with mobility governed by their archetype and bindings.
Optional `facts` become the pack's [facts](../../world-pack-sdk/docs/facts.md). Optional `economy` declares counted
goods: `kinds` as in [amounts](../../domain/docs/amounts.md), starting `amounts` by entity (`{"kind": "coin", "quantity": 5}`)
`shops` ([listings and offers](../../domain/docs/shops.md)) and `trading` between players (`{"schemaVersion": 1}`).
Declaring `playerNeeds` includes the generated world's mild environment and wellbeing rules.
The draft's top-level `presentation` sets the
visitor policy's `presentation` in the built pack and is copied to `presentation.json` for
authors. Top-level `time` selects `play` (the default, time moves with play), `own`
(time runs independently) or `either` (choose at world start). The compiler sets
`livingOnly`, `sharedGuests`, a one-player limit unless the policy sets another, and baseline behavior.

Omit `policy.games` for a world without a goal. A guest joins and listens, and the command
returns that walkthrough without searching for a win, even with `--search win`.
For one or more games, supply `policy.games` with winning endings and set
`maximumPlayers` high enough to seat the players. Each game goes through
[living winnability](#checking-a-living-game) from the opening. One game returns its report
directly. Several return `result.games` in declaration order, each with `game` (the ID)
and `report`. The first failed check stops generation and identifies that game.
These preferences grant no permission to generate assets. The compiler runs a
genesis scenario that checks the opening clock and saves it with its matching golden
reference for `pack check`. The command runs the check on the staged files, returns
its result and saves the directory only on success. Supply a fresh output path for each edit.

`pack validate`, `pack check`, `pack build` and `world check` report visitor entities missing
a [sentence form](../../world-pack-sdk/docs/visitor-policy/names.md) in a single advisory
`MISSING_ARTICLE` entry in `result.findings`. The check still succeeds.

`clockgrove pack check --pack <directory>` runs the simulator's
[external pack checks](../../simulator/docs/conformance.md#installed-conformance) on one source pack.
Staging bundles the worker with esbuild. Running it requires the optional peer `wrangler@4.176.2`
for Miniflare and real workerd. The CLI returns `result.reports` on success or the failed check in
`refusal.code`, such as `golden-match` or `workers-runtime`. Only `pack check` and `world dev`
need Wrangler. Pass an absolute path or one relative to the current directory.
The conformance journey compares Node and workerd reports and verifies rejection of a changed golden.

## Play the living examples

From the repository root, choose a row. Open `manifest.json` and
`resources/policies/visitors.json` in its folder to see the map, objects and winning conditions.

| Game | Folder | Game ID | Check options | How to win |
| --- | --- | --- | --- | --- |
| Lighthouse gallery | `examples/world-packs/lighthouse-gallery` | `climb` | `--search win` | Go north to the charts. |
| Lighthouse tower | `examples/world-packs/lighthouse-tower` | `climb` | `--search win` | Go north and then up. |
| Lighthouse hammer | `examples/world-packs/lighthouse-hammer` | `climb` | `--search win` | Take the hammer before going north and up. |
| Orchard | `packages/simulator/test/fixtures/orchard` | `orchard` | `--search win` | Visit the hives, press and pond, then finish in the cellar. |
| Humming cave | `examples/world-packs/humming-cave` | `humming` | `--max-positions 32` | Light the passage, extinguish the lamp in the seep, touch in the dark and shelve the stone at home. |
| Expedition | `packages/simulator/test/fixtures/expedition` | `retrieval` | `--max-positions 32` | Carry the lantern to the ledge, light it and bring the gallery stone back to the hut. |
| Bellwater | `examples/world-packs/bellwater` | `bellwater` | `--max-positions 32` | Take the key and lantern, open the latch and hang the bell and pearl stone on the hut hooks. |

For example, with the installed CLI, set the folder and game ID
and use the check options from the same row.

```sh
pack=examples/world-packs/lighthouse-hammer
game=climb
clockgrove pack winnability --pack "$pack" --game "$game" --search win
clockgrove pack walkthrough --pack "$pack" --game "$game" --steps "$(cat "$pack/walkthrough.json")"
```

`--search win` stops at the first winning path. It proves possibility, even if other choices
can leave a player stuck. Omit it for the full search, which can exhaust its position budget
on loops. For the last three rows, try a small frontier of 32 positions to see the coverage
report quickly. Raise the bound for a wider search. A complete search lists losing edges
in `result.traps` and explains them in `deadEnds`. At the bound, expect a nonzero exit,
`INCOMPLETE` and `stopped: "max-positions"`. The remaining positions could still offer a rescue.

These three games also have a two-player walk. For example, run each command separately.

```sh
pack=examples/world-packs/humming-cave
game=humming
clockgrove pack winnability --pack "$pack" --game "$game" --max-positions 32
clockgrove pack walkthrough --pack "$pack" --game "$game" --steps "$(cat "$pack/walkthrough-two.json")"
```

To play by hand, run `pnpm dev:world --pack "$pack"`. Call
[`play_start`](../../../docs/protocols/mcp/play/play_start.md) on the world's `/mcp`.
For two players, pass the invitation to your partner for `play_join`. Each player uses
their own token for `play_look`, chooses from their own `may.act` with `play_act` and checks
`play_games` for the ending. Use the handle returned by touch for the cave stone.
The other player can carry the light without learning that handle.

## Checking a living game

Both winnability commands select the only declared game when you omit `--game`.
For example, run `clockgrove pack winnability --pack . --game race` for a game in a visitor pack
with behavior and an explicit play, own or either clock, without an opening run. The check seats the required
players as guests with both `world-member` and `world-guest` and explores optional arrivals,
invitations and joins. For [games reserved for signed-in players](../../world-pack-sdk/docs/visitor-policy/games.md)
it checks each listed membership. Read `scope.guests`, `scope.roles` (the roles used)
and `scope.eligible` (the alternatives when restricted).
Event games wait for the world's own journal trigger. An unobserved trigger leaves the check incomplete.
The world command applies [turn restrictions](../../domain/docs/game-turns.md), including passes, to the acts and pieces the game governs.
For a game with declared visitor bodies the check tries every available start choice, each seeded
draw or the assigned order. It checks the required party together. Departures below the minimum
are outside that check. A losing opening appears in `impossibleParty` with the assigned starts,
bodies and setup walk. Its `missingBody` names an absent body only when substituting it at one
seat and replaying the same setup allows a win. These diagnostic trials share one additional
position budget of the same size. Without a winning substitution the field is null.
Secret orders, wall deadlines, player-selected starts without bodies, sides and simultaneous instances
stop with a named limitation. Both commands run installed rules after each commit, including commands triggered by
character perceptions. The check starts with pack defaults, tries the visitor menu and keeps
rule histories distinct, so loops may exhaust the position limit. A pending command,
unfinished transition or more than 4096 rule commands per act (one kernel firing page)
leaves the check incomplete.

To find one winning play, add `--search win` to either `pack from-text` or
`pack winnability --pack . --game race`. This stops on the first win and returns
`ending`, `walkthrough` and `elapsedMs`. It makes no claim about alternate branches,
traps, other goals or forced wins. It can help when a ticking clock would prevent
exhaustive search. Without a win the usual search limits and refusals apply.

For a shortest win alone, add `--search shortest`, for example
`clockgrove pack winnability --pack examples/world-packs/bellwater --game bellwater --search shortest`.
This checks retrievals along one branch of a tree of two-way passages. The prize must return to
the entrance, in hand or inside a fixed container. The checker counts unavoidable crossings,
acquisitions, placements, openings, discoveries and light changes in `lowerBound`. It tries to
meet that bound through the visitor's own acts. Humming Cave needs 10 acts, Expedition 13
and Bellwater 24. Replay `walkthrough` with `pack walkthrough --pack . --game ID --steps JSON`.

In this mode `complete` means the minimum was attained and `shortest` gives the act count.
Only the witness is explored, so `routes.complete` stays false and there are no trap or
closure claims. A different map, uncertain outcome, unavailable act or position limit can
leave the minimum unsettled. This also applies when a material fire already burns at the start,
since it can light a passage without the lamp. Omit `--search shortest` for full analysis.

The breadth-first search tries moves and handling. It follows ending, point, act and exit
conditions to select visitor offers, including tools, containers, light, discovery, giving,
joint lifts, help at ways and fastenings. It tries authored wins and losses for
giving up or agreeing to stop, including games whose only win is one of those outcomes.
Players may ask a resident to handle identifiable possessions, shove, listen for standing
sounds, pass pieces from their own hand, lay them in order or draw from a nonempty pile.
For a shared account, playing members confirm the same list of first events. Each citation
needs a witness among them. Each contributes only their own notebook entries.
Explicit roles are tried independently at every seat.
Shared checks explore departures while another player remains, and rejoining.
Each mobility-bound persona and one representative of interchangeable guests can
start. The check also tries signed-in players with eligible combinations of
mobility roles, including roles outside the admission list. A guest keeps both
guest roles. Setup outcomes identify the seating and any draws for replay. The first
membership is the default in scope. Each group must be able to win without
arrivals or further departures. A failure in `stranded` shows the position,
players, spaces, held items and walk. Shared offers and carrying moves include
author-readable `says` on the route edges. At entry a player can try to call back an item they saw picked up
or carried. The command checks that a fellow player holds it or left it behind
on departure. The menu alone does not reveal a distant drop or gift.
The recall offer returns it with its contents to its first placement, using the floor if its original container is unavailable.
Its default play time matches a drop. Ordinary reachable objects keep their command names in darkness.
Irreversible acts include their matching confirmation. The check stops short of a proof
if the visitor menu is unavailable or a required operand cannot be settled. A quantity
choice explores at most the position limit, even when the count is hidden.
For waits larger than the search budget allows, the checker tries a minute and the
declared elapsed and process thresholds. `omitted` names unresolved acts and operand
limits. The search keeps useful witnesses but withholds completion and unreachable goals.

A saved step such as `{"player":1,"kind":"offer","act":{"kind":"unfasten","target":"north"}}`
must match what that player can do there on replay. Search tries resident purchases
when the player can see the offer and holds a purse and a matching receiving pile.
The player can first earn the price by delivering work or selling goods. Search
also tries trade offers and replies. For an open-ended request it asks for one
unit and reports incomplete coverage. A walkthrough can specify both quantities.
A saved `shop-buy` offer records the stock, purse, receiving pile and unit price.
Replay uses the current menu's stock tag and fails if the price or any of those
identifiers no longer match. For a lift the helper cannot identify,
a flat reply uses `pending-lift` for the current request from that asker. A step with `result` submits a skill claim. The same act without
a claim remains a separate choice and takes fair when covered. A default fair win alone cannot prove a forced win.
When the same final act wins the same ending both ways, the walkthrough prefers an explicit winning claim.
`forcedWin` means the players can force some win
in finitely many acts against every skill result, resident reply and draw. It is null when exploration stops before
settling that question. A winning walkthrough alone shows what is possible.

Run `pack winnability-worst-case --pack . --game race` to require a forced win
from every position. Both checks report the first such failure in `unforced`
with its walk when exploration completes. A resident who can prolong a cycle
forever can prevent a forced win.

The check counts human seats after reserving the residents' seats. It tries each answer
on a resident's own menu and the fallback, without calling a model. It explores seeded
starts, private deals, clashes, routine decisions and timing, and conception draws.
An edge lists the sources of its step's `outcomes` in order. Zero follows the seed
or fallback. Other indices replay alternatives in the offline world. Keep these
numbers with a walkthrough. Players cannot choose them in live play. When seating
branches, position zero precedes a `setup` step for each opening. The position limit
also bounds the alternatives tried for any one act or opening.

In a danger area the checker can wait to the fatal threshold, in whole minutes.
`fatalFor` lists the players an act brought to zero health. The affected player can
confirm a separate `fatal` step. `deaths` lists its edge and whether death is final.
For a setback, `canWin` and `forcedWin` give the prospects from the waking position.
A null answer means the search stopped before settling it. `fatalByAct` counts transitions
to zero health by act. `setbackPositions` counts distinct destinations immediately after a setback.

A win means at least one human player wins. The result includes the shortest winning `walkthrough`,
a losing or stranded route in `loss` (with `lostEnding` when terminal), and winning endings never reached in `unreachable`.
A trap or missing goal fails the check. The search traces wins backwards to find traps,
including rooms where play can continue forever. Equivalent positions count once when time
cannot affect play. Pending decisions must match in queue order with the same time remaining and the same character
state, including the age of each needs update. With several players, the overlap window and each player’s busy time must also match relative to the play clock. Only known time-independent rules and state can merge. Water, processes,
environment, elapsed conditions and unfamiliar state or rules keep histories distinct.
The comparison keeps each player’s remembered unlit exits in dark rooms, including paired
returns. Crossing order, travel through lit passages and discovery order do not count.
The search keeps full worlds on the pending frontier and compact keys for visited positions.
`--max-positions` defaults to 1000 to bound that frontier. A bound or unfinished due
work fails with `complete: false` and a reason in `stopped`, without an unreachable claim.
At the position limit the refusal lists clock dependencies or identifies characters whose state or pending work differed on otherwise matching visits.

Read `result.routes.goals` for each declared score point and winning ending within the listed acts.
Each has a shortest `walkthrough` and `attainable` (true, false, or null for an unseen goal at cutoff).
Start at position zero after seating. Follow `routes.edges` from `from` to `to`, including alternate
paths and loops, until an edge index appears in the goal's `targets`. A goal with `start` already
holds at seating. Each edge gives the player's step, starting space, elapsed `durationMs` and
point awards, including those on the final act. `routes.blocked` records refused exits and why.

Each goal’s `routes` and the combined `routes.win` show one shortest walkthrough per set of
methods, written routes first. A subset in as few turns displaces a superset. Each way names
the obstacle, method, any tool or key and whether it was written. Force comes from the general
rules. A player can repeat a fastening word from their menu, an examination, writing
they read or were taught, or speech they heard in full. A whisper reaches only its
recipient. The walk includes the acts needed to learn the word. For sealed
fastenings, `routes.sealedRoutes` shows the extra routes found from the same seed without
the seals and names the seals responsible. The position budget applies separately to route
labels and unsealed play. `incomplete` identifies which search stopped.

With skill tests, `ordinary.walkthrough` uses fair or default results throughout.
A full check fails when `ordinary.canWin` is false. It also fails for an unattainable point,
even if optional. `missingPoints` gives each such point and its required condition.

On completion, `routes.closed` names goals that an edge puts out of reach without earning them.
Once any player earns a point, later acts cannot close that point goal.
`result.traps` identifies every edge from which all wins are lost for the rest of the game,
with the ending or the reason play is stranded. Both lists use zero-based edge indices.
An unfinished position search omits both lists because unexplored paths could still recover.
`deadEnds` groups traps by starting place and act, with a witness walk, the resulting people
and things, facts that can never be restored and goals lost on the act. These are author
diagnostics. Players still choose from their own views.

On completion, `playerTraps` gives the affected seat, friends who can still win, the
step, walk and facts removed or added. It distinguishes losing a winning path from
being confined to a space. A rescue must work without departures or arrivals.
`holds` reports the milliseconds before work resumes, or the number of acts and
elapsed milliseconds on a shortest walk that restores freedom of movement.

To turn a search win into hints, run
`pack walkthrough --pack . --game ID --steps JSON --hints fair` with the flat
`result.walkthrough` from the search. This replay drops skill claims and selected
branches, including setup choices. Only a human win returns
`result.walkthroughHints`. Copy that object to the game's `walkthroughHints` field
in place of written hints. Regenerate it after changing the route or its world.
A win that needs a lucky try can still replay with its claims without this option.

Both `pack winnability --game race --steps JSON` and `pack walkthrough` accept a saved living
golden's `steps` array. You can also supply flat acts such as
`[{"player":1,"kind":"examine","target":"lamp"},{"player":2,"kind":"go","exit":"north"}]`.
With `--steps`, omit `--game` on winnability when only one game is defined.
Flat solver steps, including skill claims and joins, replay through world commands.
Saved steps and routes containing guest-only acts run through the local guest tools with the same prerequisites as playtest replay.
These tools handle turns, roles and event starts at runtime. They can only play as guests.
A saved town win has `town: true` on the first step and replays through `play_join` in a fresh
town. Private wins replay through `play_start`.
Walkthroughs report the ending and step count. For games with a role list they also report
`guests`, `roles` and `eligible` on the result. A refused act fails a handwritten route.
A saved route can include expected refusals.

To keep a win, add `--save NAME` to a `pack walkthrough` of flat steps, whether they came from a search,
[a script](script-play.md) or your own hand. A winning route is written to `wins/NAME.json` in the pack:
the game, each act and what followed for the player who acted (`place`, `carried`, `points` and
`ending`). A saved win is never replaced. Replay it with
`clockgrove pack walkthrough --pack . --win NAME`. The first step that goes another way fails with
`WIN_CHANGED`, or `STEP_FAILED` if the act is now refused. The message and `result` give the one-based `step`, its
`act`, the place, and what was `expected` and what is `actual`. Setup outcomes and skill claims are kept
with the steps. A win played in a running world is kept [from its record](#keep-a-win-played-by-hand).

You can also hold the steps in the pack's tests and replay them with the exported executable.
For example, in a Node test, `execFileSync` throws on a refused step or a route that fails to win.

```js
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const cli = fileURLToPath(import.meta.resolve("clockgrove/clockgrove"));
const steps = [{ player: 1, kind: "move", exit: "north" }];
execFileSync(process.execPath, [cli, "pack", "walkthrough", "--pack", ".", "--game", "race",
  "--steps", JSON.stringify(steps)]);
```

Use `objectId` instead of `exit` for `pickup` and `drop`. Players are numbered from one in join order.

## Local play

`clockgrove world dev --pack <directory> --port 0` runs the
[local world](../../../docs/runbooks/development.md#local-world) from a source pack with the
same Wrangler peer as conformance and PostgreSQL 18 with pgvector 1.0.x or 0.8.6+ on
`PATH`. Use `--port 0` for a free loopback port, `--seed` for repeatable play, `--scenario`
for a named starting state and `--hours` for the lifetime (default four hours).
Repeat `--client-origin` for browser origins or `--safety-rule` for additional safety rules.

Run `clockgrove world dev --pack pack --environment staging --spend-cap 1` to try
the deployment’s personal-details check, moderation and crisis judges, bringing limits
and media. The command reads `deploy/environments/staging.json` in the pack or,
for a generated project, beside `pack/`. Use your local `OPENROUTER_API_KEY` when
`modelGateway` is `openrouter`, otherwise `VERCEL_AI_GATEWAY_API_KEY`. Paid media
uses its own Vercel key under the same cap. The example caps the session at one dollar. A judge needs
`priceUsdPerMTok` or a known engine ceiling. Deployment secrets, issuers, domains,
databases and buckets stay out of local play.

An explicit `--media-file` takes precedence over `mediaFactory`, then `WORLD_MEDIA`.
The environment’s `playerMedia` takes precedence over `PLAYER_MEDIA`. A matching
shipped scene is shown before the live painter is asked to fill a gap.

### Pictures in the world's style

In `look.json`, give the current place or a visible person a PNG or SVG in `pieces`,
just as for `thing:<id>`. For example, `"place:beacon.hall": "pieces/hall.svg"`
replaces the daylight or illuminated tile and `"person:keeper": "pieces/keeper.svg"`
replaces the kind token for the person with ID `keeper`. Keep the common pieces
for other scenes. Changing a file changes the picture look. Run `clockgrove media scenes`
with a zero limit to list outdated paintings.

For lettering already painted on a backdrop, add for example
`"backdropLettering": {"place:beacon.hall": ["Harbour Stores"]}`.
Use exact spelling and case. Each key must name a backdrop in `pieces`.
Give each a nonempty list of signs of 1 to 64 characters each. The look
check validates the list. The painter leaves visible signs alone and the
reader ignores them only for that backdrop.

With authored activities, `clockgrove pack visible --pack pack` lists each resident's
`kind` and `words` under `activities`. A look reports the activity by sight. While the
resident walks it reports walking, keeping the intended task private.

Run `clockgrove pack visible --pack pack --look picture/look.json` to check piece
selection offline. For each fact listed in `facts`, `result.coverage` shows every
value in the pack's visible vocabulary by subject, including states absent at
the start. Each row checks one value in isolation. Read `piece` for the selected
key, `fallback: true` when only the caption shows this value, and
`illuminated` when a place uses a different
piece by lamplight. For example, a chest in the `boxes` family might use
`family:boxes@lid=open` when open and `thing` when closed. The check reads
piece keys without opening image files. It opens and checks the optional
caption font. Set `"font": "fonts/Regular.ttf"` in `look.json` to replace
Literata with one outline font inside the look directory. Its licence must
allow shipping the font with the world.

From the directory containing your trusted `look.json`, build `style.json` with the look and all its
assets. Each key in `files` is the relative path used in `pieces`, `sounds` or `font`.

```sh
node --input-type=module <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
const look = JSON.parse(readFileSync("look.json", "utf8"));
const paths = [...Object.values(look.pieces), ...Object.values(look.sounds ?? {})];
if (look.font) paths.push(look.font);
const files = Object.fromEntries(paths.map(p => [p, readFileSync(p, "base64")]));
writeFileSync("style.json", JSON.stringify({ look, files }));
JS
```

From the world directory, run `clockgrove dev --pack pack --media-file picture/style.json`
if the style lives in `picture/`. This is shorthand for `clockgrove world dev` with the
same options. From an engine checkout use
`pnpm dev:world --pack <directory> --media-file <path-to-style.json>`.
Paths resolve from the launch directory. The file takes precedence over `WORLD_MEDIA`.
For a player allowed pictures, request `turnMedia: "pictures"` on a turn in a place
named in the look.

### Saves

Stop with Ctrl-C. Run the same command again to continue your private worlds.
Keep each guest's play token private and reuse it with the new origin. For signed-in play
use the new credentials on the ready line. Scenarios run once when the world is created.
After an interruption PostgreSQL recovers committed acts. Check your place before acting again.

To remove every private world while keeping the town, stop the server and run
`clockgrove world clear-private --pack <directory>` with the same seed, scenario and movement
grant. It prints the save path and world count before deleting. Private guest tokens and
passes stop working. Guests in the shared world can keep playing with their shared tokens.

The ready line's `saveDirectory` holds the database, keys and Worker storage under
`$XDG_STATE_HOME/clockgrove/worlds` (default `~/.local/state/clockgrove/worlds`).
The pack's real path, seed, scenario and player movement grant select a save.
Run one server per save. Keep the folder private. Stop the server before moving
the whole folder aside to start over. A different built pack hash refuses to open
the save. Restore the original pack or use `--ephemeral` to try edits in a fresh
world that is discarded on exit. Playtests use this flag automatically.

`clockgrove world dev --example reference` selects the bundled copy of `worlds/fixture/reference`
at `examples/reference` in the installed package. It accepts the same local play options,
including `--scenario showcase`. `clockgrove world dev --example fixture` selects the bundled
copy of `worlds/fixture` at `examples/fixture` (manifest, resources and `runtime.json`), a
non-reference pack with no scenarios that starts at genesis. Choose either
`--example reference`, `--example fixture` or `--pack <directory>`. Each example is a
complete source pack. Copy the directory to make changes and pass the copy to `--pack`.

The owner can add `--grant-player-move-object` at startup to let the local player
settle objects in every space for this run. The grant is off by default.
See [object settlement](../../../docs/protocols/runtime-world-commands.md#authority-and-readiness).

The CLI owner has the full `owner` role in the local world. This lets you set
the preview budget, moderate conversations and register usage webhooks. Running a local
world grants no roles in hosted worlds.

Local Talk turns, including scenario turns, record a scripted `wake.triage` shadow decision.
Owners can [preview the recorded decision](../../../docs/protocols/model-costs.md#preview-a-recorded-model-call)
using its call ID. Each sample costs 12 synthetic microdollars against the separate preview
budget. The decision stays scripted even when Talk uses a gateway key.

For offline private [games](../../../docs/world-and-play.md#game), add `--referee-script rulings.json` to `clockgrove world dev`.
The file maps exact attempt text to recorded rulings. For example, use the public IDs
from your game for a mark chosen from the player's words alone.

```json
{
  "Scratch the desk with the hammer.": {
    "kind": "mark", "grade": 1, "toolId": "beacon.hammer", "targetId": "beacon.desk"
  },
  "Turn the desk to gold.": { "kind": "none" }
}
```

The game checks each choice against the current menu. The script takes precedence over
the referee's model and needs no key. Missing text gets a `referee-unavailable` refusal.
A recorded `none` accepts the attempt with no effect.

To use your own Vercel AI Gateway account, set `VERCEL_AI_GATEWAY_API_KEY` in the environment
and run `clockgrove world dev --pack <directory> --spend-cap 1.50` for a $1.50 session limit.
A key requires a positive dollar cap with up to six decimal places.

Wait for the `clockgrove.world.ready` JSON line on stdout. Give the player only their own
credential. The [client SDK](../../client/README.md) uses `origin` and `scope` from that line.
Send SIGTERM and wait for exit code 0 to finish cleanup. Diagnostics go to stderr.

### Keep a win played by hand

Add `--record FILE` to `world dev`. It writes every guest's `play_*` calls and their answers to that file as they
play, with players numbered in the order they came and their tokens and invitations hidden. The file holds what
the players said and is replaced by the next run. Once a game is won, keep it with
`clockgrove world playtest save --pack <directory> --record FILE`. It is then a
[playtest golden](#playtest-goldens), and `world playtest replay` names the step where a later replay differs.

### Owner inspection

Use the ready line’s `mcpUrl` for the local [world MCP server](../../../docs/protocols/mcp.md).
Send `Authorization: Bearer <owner.credential>` on each request. The player credential
receives HTTP 403 for every inspection tool.

- Read `world_journal` and use `event_why` to follow an event’s causes.
- Find a run with `run_search` and read its receipt with `run_receipt`.
- Filter `model_call_search` by `traceId` to see the model calls for one trace.

### Session spend

Without a key, play stays scripted. With `VERCEL_AI_GATEWAY_API_KEY` in the environment, use for example `pnpm dev:world --spend-cap 1.50`. Only the launcher’s host sends the key to Vercel AI Gateway. One process shares its limit across actors, scenario setup and repeated play. Restarting starts a new allowance. The playing agent’s own bill is separate. A keyed run also opens the shared world's referee (`play_act`) within the same cap; its budget row's limit is the cap.

The ready line adds `spendCapMicrousd` for paid runs. Send `GET /v1/runtime/spend` to the ready origin with `Authorization: Bearer <owner.credential>`. The reply gives `capMicrousd`, `spentMicrousd` (including outstanding reservations), `refusedCalls` and `code` (`null` or `spend-cap-reached`). `GET /v1/runtime/spend?for=referee` gives the referee's own calls instead: `pricedMicrousd` (the cost the gateway reported), `pricedCalls`, `unpricedCalls` and `refusedCalls`; a call the gateway gave no cost for is unpriced, even with token counts. A dollar is 1,000,000 microdollars. A ceiling above the balance blocks dispatch, even on the first call. Unknown costs keep the reserved amount. A spent model budget leaves the world running.

Each model call also prints one line on stderr as it settles, such as
`{"event":"model-call","feature":"visitor-referee","callIdSha256":"…","outcome":"succeeded","costMicrousd":1200}`.
`feature` says what the call was for. For the model, tokens and cost of past calls use `model_call_search`
from [owner inspection](#owner-inspection).

The local Worker installs one host service with `installLocalSpend` for a keyed run.
Each attempt, including decisions, reserves bounded input and output at trusted rates for
`anthropic/claude-opus-5.5`. Other models are refused before dispatch. Existing budgets still apply.
Only reserved requests use the host credential at the fixed Gateway destination.
Settlement rounds reported or rate-derived costs up to microdollars. Callers receive
`spend-cap-reached` and can continue with their usual fallback. Embedding and transcription lack
a priced ceiling and take their unavailable paths in keyed local runs.

## Private worlds

Run `clockgrove world dev --pack <directory>` with a visitor policy whose `games` define the endings and
points. At the ready line's `mcpUrl`, [`play_start`](../../../docs/protocols/mcp/play/play_start.md) opens a world of the
player's own and returns their token. Pass it to `play_look` for what they perceive and may do, and to `play_act` with an act such as
`{"action":{"kind":"go","exit":"north"}}` or the player's own `words`. Friends enter with `play_join` and the
invitation. The world survives shutdown. Reuse the same pack path, contents and seed to resume.

A storyteller, the AI between a player and a world, plays over the local world's
[guest tools](../../../docs/protocols/mcp/guest-play.md) at `/mcp`. A program that plays for guests,
such as a storyteller reached by text message, can
[resume a guest's game after a restart](../../../docs/protocols/mcp/guest-play.md#programs).
The local world trusts the ready line's `owner.credential`, so send it as the `Clockgrove-Program`
header: `play_start` and `play_join` then take `guest`, its own name for the player, and after a restart
the same name is the same guest, with a fresh token to use in memory. No guest token is stored.
A program without a trusted credential keeps using the guest token.

### Agent playtests

`clockgrove world playtest --pack <directory> --app claude-code [--runs N] [--time-limit SECONDS]`
starts one disposable world per attempt. Install Claude Code on PATH and set `CLAUDE_CODE_OAUTH_TOKEN`
or `ANTHROPIC_API_KEY`. The game text goes to Claude and usage counts against that account.
Each fresh session uses `play_start` with entry `one`, `play_look`,
`play_act` and `play_games`. The last tool shows the player's own win and score. The run
uses the private world id as its game id.
Attempts run in sequence
(default one, positive integer) without retries. `--time-limit` (positive integer, default 600)
bounds the agent session in seconds; world start-up has ten minutes.

Each attempt ends in one `outcome`: `won`, `played` (printed "played without winning"),
`timed-out` (printed "ran out of time": the session reached the time limit) or `failed`
(printed "agent failed (<reason>)"). The world determines a win, and a win still counts
if Claude Code later fails. Each summary reads `Run N: <outcome>, score S/M, K action calls`
with `?` for an unavailable score and action calls including refusals, for example
`Run 1: agent failed (not installed): <detail>, score ?/?, 0 action calls`.
No wins means a nonzero exit.

A failed run records `failure: {reason, exitCode, signal, spawnError, detail}`; otherwise
`failure` is null. `signal` is the signal that ended Claude Code and `spawnError` the error code
(such as `EACCES`) when it could not be started; each is null otherwise.
`reason` is one of:

- `not-installed`: no `claude` on PATH, exit 127, or error output says not installed or command
  not found.
- `exited`: another non-zero exit code or signal, a start failure (printed "could not start:
  <code>"), or an error result event even with exit code 0; `exitCode` holds the code.
- `refused`: the result event or error output reports a usage, rate or credit limit, or a
  login, API key or authentication problem.
- `world-not-started`: the disposable world did not become ready.
- `interrupted`: stopped by Ctrl-C or a termination signal.

`detail`, also printed, is the result event's error, then standard error, with whitespace
collapsed, Claude and world credentials, issued player tokens and home paths (as `~`) removed,
cut to 300 characters. Recorded calls drop the same credentials, tokens and home paths.

Keep or delete `playtests/<runId>.json` in the working directory as needed. Each file
records the app, reported model, pack ID and version, toolchain version, calls and answers
with credentials removed, `outcome`, `failure` and `won`. The boolean `harnessCompleted`
reports whether Claude Code exited successfully. Treat game text as private when sharing records.
The record keeps free words, tool and target. Each turn's `gameScore` gives the caller's score
in their current game or latest ending. The summary shows the best observed score and highest
reported ceiling. An unbounded game has no ceiling.

Run `clockgrove world playtest cost [directory] [--set ID]` with the world stopped
or running. The command treats the JSON run files in the directory (default
`playtests/`) as one set. To select one invocation, use the `setId` shared by
its run files. The tab-separated table shows the set, runs and games. Each
amount in USD is followed by its input plus output token count. The total
combines agent, world and judges. Missing evidence reads `unknown`, or
`at least` followed by the known subtotal when positive.

Run `clockgrove world playtest compare <before> <after>` to compare two sets.
Each argument is a directory of run files, a group directory or a `setId` in `playtests/`.
For a group, compare each player as one run using the report and its numbered transcripts. A case
is one pack ID and app. For each case and overall, a table gives win rate,
`play_act` calls up to the first win, score reached, share of all `play_act` calls
refused, refusals per code and repeated calls whose answers changed only the
turn. In a case, a measure is improved or worse only when the means differ by
more than twice the combined standard error of both sets. Otherwise it is
within noise. Fewer than three values on either side reads `too few repeats`.
The overall judgement combines the case judgements, so a change in how many
runs each case has is not read as a change, and reads `mixed` when cases
disagree. Runs with no answer showing a started game are named as never
played and kept out of every measure. Each case also lists how many runs
reached each score, with equal counts merged into ranges. A worse case names
the first losing after-run and its first refused attempt that no before-run
had: the same place (from the answer before the call), action and refusal
code, or action and code alone when a record has no place. When every refusal
was refused before too, it says no new refusal explains the change and names
the run's last call. Last comes each
set's cost row as in `playtest cost`. Worse results still exit 0.

Each file records a `games` array with one `{gameId, world}` entry per distinct
game started. The top-level `gameId` and `costs.world` describe the first game.
For files without `games`, the report also reads game IDs from recorded starts.
The report ignores `outcome` and loads files without it.
Only the first game can use `costs.world`. Run and set totals count each game's
world cost and count the run's agent and judges once. When a run starts multiple
games, each game's share of agent and judge spend is unknown. An empty judge
list still means no judge spend.

In `costs`, `agent` uses Claude Code's result cost rounded to the nearest
microdollar and includes cache reads and writes in input tokens. Before shutdown
the runner reads each game's `world` from the [model cost query](../../../docs/protocols/model-costs.md) scoped to that world
with the local owner's credential. An unavailable part is null. The
`judges` array holds one total per judge and starts empty (no judge spend).
Totals use `calls`, `knownCostMicrousd`, `unknownCalls`, `inputTokens` and
`outputTokens`. Missing token counts may be null. A failed start has no game
row but contributes to the run and set. Records without costs still show
their runs and recorded games with unknown costs.

### Group playtests

`clockgrove world playtest --pack <directory> --app claude-code --goals <file.json> --players N [--shared] [--steps N] [--time-limit SECONDS] [--spend-cap DOLLARS]`
runs N players (positive integer) at the same time against one disposable world; `--goals`
selects this mode and `--runs` is rejected. The goals file is a non-empty JSON array of
`{"goal": text, "reach"?: {"place": space id} | {"won": true}, "talk"?: true, "stay"?: N, "odd"?: N}`
(N a positive integer), each with at least one of `reach`, `talk`, `stay` and `odd` and no other
key, every place a space of the pack's visitor policy; player k gets goal
(k-1) mod length. Each player is a fresh Claude Code session using the same tools as a solo run
in its own private world. With `--shared` each calls `play_join` in place of `play_start`
and can also use `play_why` in the world they share
(the pack must set `sharedGuests: true`; `examples/world-packs/shared-lighthouse` in this
repository does, and the World playtest workflow's defaults play it shared, passing the key and
its `referee-spend-cap` input). Player 1 is also
told to try odd actions the world does not model, with an `odd` part of its goal's `odd` or
else 3; a player whose goal names `odd` is told too. `--steps` (default 40) is Claude Code's
`--max-turns`; `--time-limit` (default 600) bounds each session in seconds. Usage errors and an
invalid goals file exit 2.

With `VERCEL_AI_GATEWAY_API_KEY` in the environment and `--spend-cap` (dollars, up to six
decimal places, as `world dev`), the world starts with its model referee. The playtest removes
the key from its own environment at once, passes key and cap only to `world dev` (see
[Session spend](#session-spend)) and scrubs the key from transcripts; players get only their
allowlisted environment. A key without `--spend-cap` exits 2 with
`VERCEL_AI_GATEWAY_API_KEY requires --spend-cap <dollars>`, `--spend-cap` without a key with
`--spend-cap needs VERCEL_AI_GATEWAY_API_KEY for the referee`. Without either, odd actions get
the world's referee unavailable or off refusals and do not count.

Each part is checked from the player's own calls and the world's answers, with no model:

- `place` requires the goal's id in `look.place.id`. A win requires a `play_games` ending
  with `you: true` and `result: win` on the same player.
- `talk`: met at the first call by which the player has both spoken (a committed `play_act`
  of kind `say`, `whisper` or `talk`) and heard someone
  else (a non-emote `speech` line whose speaker is not the player: not its `personaId` or
  `guestId`, not named `you`), another player or a character alike.
- `stay` N: N waits (`play_act` of kind `wait` answered `waited` or committed on retry).
  With a place, only waits at or after arrival whose answer shows the place count.
- `odd` N: N attempts (`play_act` with `words` or an action of kind `attempt`, excluding tool errors)
  the world ruled on, allowed or refused on their merits. An attempt is not ruled when its final
  answer is a referee failure (code `unavailable`, `referee-off`, `referee-budget`, `referee-paused`,
  `referee-unavailable`, `spend-cap-reached` or `budget_exceeded`, or "The referee is unavailable
  for this action.", "The referee could not decide this action.", "The referee has no budget left
  for this action." or "The referee is off for this game.") or is pending with no retry settling it.

A Claude Code `PostToolUse` hook (passed in `--settings`, the only hook the session loads)
keeps the session's calls in `goal-calls.jsonl` beside its script in the session's temporary
home and ends the session with `{"continue": false}` at the call after which every part is met,
so a player changes nothing in the world after it; otherwise the step or time limit ends it.
The session's result event still carries its tokens and cost.

Each player ends in one `outcome`: `reached` (every part met), `stopped` (ended without
reaching), `step-limit` (printed "hit the step limit"), `timed-out` or `failed` with the
`failure` reasons of agent playtests. `reached` is true only when every part is met; an arrival
alone does not reach a goal that names more, so such a player ends `stopped`, `step-limit` or
`timed-out`.

The run writes `playtests/<setId>/report.json` and `playtests/<setId>/player-<k>.jsonl`, every
stream-json event with credentials, issued tokens and home paths removed. `playtest cost` reads
only the top-level JSON files of its directory, so it skips these. The report records `setId`,
`app`, `toolchainVersion`, `pack`, `mode` (`private` or `shared`), `steps`, `timeLimitSeconds`,
`violations`, `oddActionsNotRuled` (summed over players), `referee` and per player `player`, `runId`, `goal`, `reach` (null when the goal names none),
`score` (best), `maximumScore` (declared ceiling, both scores null when unknown),
`won` (final game result, independent of the goal), `parts`, `oddActions`, `odd`, `personaId` (from
`play_join`, else null), `outcome`, `reached`, `failure`, `toolCalls`, `toolErrors`,
`tokens` (`{input, output}` or null), `timeMs`, `costMicrousd` (null if any call is unpriced),
`model`, `transcript` and `others`: per other joined player its `personaId`, the call numbers
whose `people` listed it (`seenInCalls`) and the `perceived` lines about it: the `text` of each
`items` entry whose `personId` is its `personaId` (a join or movement it was seen making), with what it
said, whispered or emoted quoted as `<personaId> said|whispered|emoted: <text>` by the world's
speech kind. `parts` lists the goal's parts in the order place or won, talk, stay, odd, each
`{part, met, call}` (`call` 1-based, null when unmet) with `place`, `turns` and `stayed`, or
`actions`, `tried` (ruled attempts) and `unruled`. `oddActions` is
`[{call, text, status, code, reply, ruled}]`: in shared and private living play the
outcome's status and code and its reason or text, a `pending` one replaced by the answer of the
`play_act` that passes its retry. A call whose result never came
(the session ended first) meets no part and is no odd action. A retry stands for the
pending action whose retry it passes: its committed answer is that speech or wait, and it is not
another odd action.
`referee` is null without a key, else `{capMicrousd, spentMicrousd, pricedCalls, unpricedCalls,
refusedCalls, worldSpentMicrousd, code}`, read once every player ended and before the world stops
with the owner credential. `spentMicrousd` is what the gateway reported for the referee's own
calls only (`GET /v1/runtime/spend?for=referee`), `pricedCalls` how many it priced and
`unpricedCalls` how many it never priced (failed, lost, still open or without a reported cost),
so they are counted, not guessed. `worldSpentMicrousd` and `code` come from
`GET /v1/runtime/spend`: everything the world holds against the cap, character choices, unpriced
ceilings and tariff estimates included. Fields are null when a
read failed. A player's `costMicrousd` stays its own agent bill. `oddActionsNotRuled` counts
every player's odd actions with `ruled: false`, whether or not its goal has an odd part. An
answer is no ruling when the referee was unavailable, out of budget or off, the game was already
won, or another player's move or a runtime error (`world_command_conflict`, `http-<status>`)
stopped it first. [Model judges](#model-judges) later add `judges`.

Each player prints `Player K (goal G[, odd actions]): <outcome>, C tool calls, E tool errors,
T tokens, S s, $cost`, then `  goal: <part> (call N|not met), …` with parts written
`place <id>`, `win`, `talk`, `stay <stayed>/<turns> turns` or `odd actions <tried>/<actions>`
(plus `, N not ruled` when any), then `  saw Player J in C calls, P perceptions` for each player
it saw. After the players come `Odd actions not ruled on: N` when any player had an odd part or
tried an odd action and,
with a key, `Referee: $S spent of $C cap, U unpriced calls, N refused calls (world $W held against
the cap)` (or `Referee: unknown spend of $C cap`).
Each violation prints a `Violation:` line, then `Report: <path>`. The exit is 0 only with no
failed player, no violation and no interruption; otherwise 1.

The perception check is deterministic and uses no model. Its vocabulary is the visitor
policy's entities and spaces (the policy is the manifest policy whose resource has type
`clockgrove.visitor-policy`, at any path), every `{id, name}` in a `people` array of any answer
(a private look's own "you" entry gives no name) and each player's own ids: its `personaId` and
every string under `guestId` or `personaId` in its answers. Perceivable on a call: every string
`id` in that answer, strings under `to`, `placeId` or `personId` (a visitor a perception is
about stays perceivable after it left the look), the player's own ids, the actor (first
token) of each `perceived` line and, by name, the destination an exit's description names
("It leads to <name>."). It scans strings under `description`, `text`, `reason`,
`observation`, `opening`, `message` or `summary`, each `perceived` line
without its actor, and a plain-string answer as field `(text)`; speech ("X said: …",
whispered, emoted) is scanned only before its first colon. An entry is named by its id as a
whole token (a dot that ends a sentence ends the id; `beacon.master.kind` does not name
`beacon.master`) or its name as whole words, case-insensitively; a name shared by several entries
counts when any is perceivable. Each unperceivable named entry is reported once per call as
`{player, runId, call, tool, id, name, field}` with the first field naming it.

#### Playtest goldens

A won playtest can be kept as a regression check. These playtest goldens are distinct
from pack scenario goldens in `<pack>/goldens/`, which `clockgrove pack check` runs
unchanged.

`clockgrove world playtest save --pack <directory> --record <file> [--name <name>] [--wording STEP=TEXT ...]`
writes `<pack>/playtest-goldens/<name>.json`. The name defaults to the record's file name without
`.json` and may use letters, digits, `.`, `_` and `-`. Only a record with `won: true` can be
saved. The last game answer must show a win.
Starting another world clears the earlier win. For a shared win, give `--record` the
set's `report.json` beside its player transcripts. The report keeps `won` and `callOrder`,
pairs of player number and zero-based call index in answer order. For other runs the last
`playing` or `won` answer must show a win. An existing golden is never overwritten. The command exits 0 when saved, 1 when the
record is unreadable, not won, the golden exists or a wording is missing or misplaced, and 2 for a
usage error.

A golden is `{pack: {id, version}, steps: [{action, outcome, ruled?, state: {place, carried, score}}]}`
with one step per `play_act`, `play_undo`, `play_leave` or `act` call in the winning game.
A temporary step-out by the visitor or a peer lets them act again from their last view.
A returning visitor's `play_join` is a step that reuses their slot and replay token.
The record's other worlds are left out. Living steps add `player` (one-based join order), `seated` (visitors
entered), and the receipt's `status` when present. `afterJoin` counts arrivals through the score read. A score read adds the `observer` slot and game definition
when available. The last step checks that observer's win.
`outcome` is the refusal code, or `playing` or `won`.
`place` is the answer's look name, `carried` the sorted inventory names and `score` the
score; each is null or empty when the answer lacks it. `ruled: true` marks a step the engine
answered with an AI ruling (`ruling` in the answer). Ids found in play are generated, so the
operands `objectId`, `containerId`, `toolId`, `targetId`, `characterId` and `target` are saved as
`{"self": true}` for the player, or as `{name, description?, carried?, person?}` from the answers
before the step, and resolved against a fresh `look` on replay to the entity with that name,
description, carrying and kind. A later entry for an id updates only what it states, so a
name-only entry keeps the last description; `carried` follows the latest answer that lists the
inventory, and an id seen among people stays a person. A reference that matches more than one
entity on replay fails that step rather than picking one. A player target uses its slot, only when perceived by the actor.
Tokens, game instance ids, model, costs and the agent's own words stay out of the golden.
Use repeatable `--wording STEP=TEXT` for attempts, speech, whispers, talk, emotes, writing and
orders. Ruled attempts require it. Other omitted wording and player-created labels use fixed substitutes.
For build, describe and name, supply each label separately with `--wording STEP.name=TEXT`
and `--wording STEP.description=TEXT`. Build also accepts `STEP.exit` and `STEP.returnExit`.
Later references and expected observations follow these choices. Saving reports each substitute. Unsupported fields, personal uploads and ambiguous
operands fail at save time with the step and field. Offers, votes and dealt pieces use the
acting player's observations. Any answer, including offered acts, can identify an operand.
Unnamed pack ids remain literal. Split goods refer back to their receipt and purchases
use the corresponding fresh stock tag at the recorded price. A paid hint keeps its level and accepts a new quote during replay.
A refused guess at an unseen thing stays literal. A change in effect, including a change from
a ruling that nothing happened, fails the check.

`clockgrove world playtest replay --pack <directory>` starts one local world with no model key,
so its referee is off, and plays every golden in a fresh game through the world's own `/mcp`. Before each step except re-entry or while stepped out it
calls `play_look` and stops the golden at the first outcome or state difference. Each golden prints
`<name>: passed, N steps` or `<name>: failed at step I (<kind>): <difference>`.

Replay starts a private play-time world with `play_start`. Friends enter with `play_join`
at their recorded positions. Each has a fresh token and separate observations. Replay sends
moves as `go`, pickups, drops and deposits as `carry`, and other acts directly through
`play_act`. Retries and confirmations use fresh receipts. Replay checks each turn's score,
using `play_games` for a separate observer.

A golden with a ruled step or a paid hint is live. Hints need the live world to screen their text before quoting a price. Without `--live` it is listed as
`Skipped live golden <name> (replay with --live --repeats N)` and not played.
`--live --repeats N` plays the others first, still in a world with the referee off, then each
live golden N times in a second world. Only that world gets the author's
`VERCEL_AI_GATEWAY_API_KEY` with the required `--spend-cap DOLLARS`, or uses
`--referee-script FILE`, whose entries may be lists answered in order. A live golden passes
only when every repeat matches. Its report reads `<name>: passed, M of N repeats matched`
(or `failed`), then `step I (<kind>): M of N matched` per ruled step and the first failing
repeat. Live replays use the author's key and are not run in CI.

Replay exits 0 when every played golden passes or all are skipped, 1 when a golden fails,
none exist, one cannot be read (named on stderr), the world does not start or the replay is interrupted, and 2 for a usage error.

### Model judges

`clockgrove world playtest judge --seeded --judge <provider/model> [--judge <provider/model> ...]`
calibrates judges, and
`clockgrove world playtest judge <set> --judge <provider/model> --judge <provider/model> --tie-break <provider/model>`
scores a group playtest set. `<set>` is a set directory or a `setId` in `playtests/`. Model ids
are AI gateway ids such as `openai/gpt-5`. Set `VERCEL_AI_GATEWAY_API_KEY`; each judge's
prompt, including the transcript, goes to that model's provider through the gateway, so treat
game text as private when choosing judges. Each assessment call is limited to 30 seconds and
tried up to 3 times (waits of 1 s, then 2 s), unless the gateway answers with a 4xx status other
than 408, 409 or 429. Timeouts, network errors, 408/409/429/5xx and an answer that fails the
schema or answer check are tried again.

Every try is appended as it ends to a call ledger: `<set>/judge-calls.jsonl` for a set,
`playtests/judges/<provider>/<model>.calls.jsonl` for `--seeded`. Each try is one JSON line
with `rubricVersion`, `judge`, `transcript` (SHA-256 of the rendered transcript), `items`,
`costMicrousd` (null when not reported), `inputTokens`, `outputTokens`, and the accepted answer
as `output` or the failure as `error`. Rerunning the command reuses a saved answer with the same
rubric version, judge, transcript and items (its quotes checked again) instead of asking; when
it reused any it prints `Reused N saved answers.` as its last line. A last line left without its
newline (an interrupted write) is ended before the next try is appended, so that line alone is
skipped. A ledger that exists but cannot be read stops the command, before any call, with
`Could not read the call ledger <path>.`; one that cannot be appended stops it with
`Could not save the judgement.`. `--seeded` holds `playtests/judges/.judgement.lock` while it
runs, as a set's judging holds `<set>/.judgement.lock`: while it exists another `--seeded` is
refused with exit 2.

Rubric v1 (`rubricVersion` 1, sent to each judge with the transcript, which it must treat as
untrusted data) has five items: `consistent` (does the world stay consistent from turn to
turn?), `responsive` (do characters respond to the player?), `reachable` (is the player's goal
reachable in this world?), `encounters` (are encounters between players consistent from both
sides?) and `interesting` (is the world interesting to play?). Each item gets an integer `score`
from 1 to 5, a `quote` copied verbatim from the transcript and a one-sentence `reason`;
`encounters` may have score and quote null when the player met nobody. An answer with another
score, missing or extra items or non-text fields is a failed call. A score whose quote does not
occur in the transcript, with whitespace collapsed on both sides, is kept with
`rejected: "quote not in transcript"` and counts as no score; so is a null `encounters` score
that gives a quote not in the transcript.

A judge reads one player at a time, rendered as plain text: the player number and persona, the
goal, the other parts the group playtest required of it from its report's `parts` (in a place,
won, talked, waited N turns, tried N odd actions; without whether each was met), each guest-tool call as `Call N <tool> <input JSON>` with its `World:` answer, and a
`Seen by other players` section with, for each other player, `Player K: saw <persona> in their
calls N, M` for the calls whose answer listed this player's persona among the people present,
then their `perceived` lines about it (or `nothing`).

For each player, judges A and B score every item. An item is disputed when the two scores are
more than one point apart, exactly one is null or either is rejected; the tie-break judge C then
scores only the disputed items. A disputed item's `final` is the median of the three scores when
all three are accepted numbers, else C's accepted score, else null. An undisputed item's `final`
is the mean of A and B (null when both are null). Agreement is unweighted Cohen's kappa over
the items where A and B both gave an accepted 1–5 score, null when undefined. Cost per judge
adds the gateway's reported cost of every try in the ledger for that judge on the current rubric
and transcripts, this run's and earlier runs', failed and repeated tries included, rounded to the
microdollar, with their input and output tokens; a try without a reported cost (a timeout among
them) counts in `unknownCalls`.

The seeded set is five transcripts shipped with the toolchain, each with one named flaw in a
different rubric item. A judge catches a flaw when it gives that item an accepted score of 2 or
less. `--seeded` scores all five with each judge in turn, writes
`playtests/judges/<provider>/<model>.json` with `rubricVersion`, `judge`, `seeds` (per seed
`flaw`, `name`, `scores` and `caught`), `caught`, `missed` and `cost`, and prints per judge
`Judge <id>: caught N/5 (<items>), missed <items>` and `Cost <id>: <amount>, C calls, I input +
O output tokens`. A seed whose call still fails after its tries is left out of that judge's
`seeds` and listed in the report's `failures` (`flaw`, `reason`); the report is still written,
its line ends `, missing <items> (not admitted)`, stderr says
`Judge <id> failed on the <flaw> seed after N tries: <reason>`, the other judges go on and the
command exits 1. Such a report lacks a seed, so it admits that judge to no set until a rerun
scores the seed.

Judging a set is refused, before any model call, unless the two judges and the tie-break come
from three different providers, none is the players' model family (`anthropic` for app
`claude-code`; an unknown app is refused) and each has its own seeded-set report for the current
rubric version: one whose `judge` is that id, with one result for each seed (so not one
with a failed seed), each holding
the whole `scores` calibration writes (each item exactly what the answer check makes of its
score, quote and reason on that seed, its rejection included) and a boolean `caught` that follows from them by the
calibration rule (accepted, and 2 or less on the flaw's item), and whose `caught` and `missed`
agree with those results. The set prints the rubric and judges, one line per player and item
(`Player K <item>: A <score> "<quote>" | B … [| disagreement, tie-break C …] → <final>`, with
`rejected (quote not in transcript)` or `n/a` in place of a score), the agreement, a cost line
per judge and each judge's flaws caught and missed from its seeded-set report. It writes
`judgement.json` in the set with `rubricVersion`, `rubric`, `setId`, `judges`, `tieBreak`,
per player `player`, `transcript` and per item `A`, `B`, `C` (null when not asked), `disputed`
and `final`, then `kappa`, `costs` (one total per judge id), `flawsCaught` and `failures`
(`judge`, `player`, `transcript`, `reason` each; empty when none). It also adds to
the set's `report.json` a `judges` array with one total per judge in the order A, B, C, in the
shape of a run record's `costs.judges`. Both files are written beside their places first and then
replaced; when either fails, the earlier `judgement.json` and `report.json` are kept. An
interruption while they are replaced waits until both are replaced or both are put back, then exits
130. Before its
first gateway request the command creates the set's `.judgement.lock` and removes it when it ends
or is interrupted; when that file already exists it refuses with no gateway request, naming the
file to delete if no other judge command is running on that set. A command killed outright leaves
the file behind.

When a set's call still fails after its tries, judges A and B are still asked on every player and
C only when A and B both answered. The command finishes the other players, writes
`judgement.json` and `report.json` as usual, prints
`Judge <id> failed on player K (player-K.jsonl) after N tries: <reason>` on stderr (a timeout
reads `timed out after 30 s`) and exits 1. An item whose final needs a failed judge (every item
when A or B failed, the disputed ones when C failed) has `final` null with `missing: true` and
the failed judge's field null; its line reads `A missing` (or `B missing`, or
`tie-break C missing`) and `→ missing`. Agreement uses only items both A and B scored.

Exit codes: 0 when judged; 1 when a gateway call still fails after its tries, once the rest is
finished and written, or when the set's report, transcripts, ledger or output files cannot be
read or written, in which case the command stops there: a set writes no judgement or report,
while tries already in the ledger and seeded-set reports already written stay; 2 for usage
errors, a missing key or a refusal.

## Generated worlds

`world check --brief <file> --pack <directory> --out <artifact>` validates the brief, then
rebuilds the pack artifact in the same process using the existing brief-check and pack-build
implementations. It retains pack build's refusal when the output already exists and never removes
a caller-supplied path. The generated world checker removes only its known `artifact.json` before
calling this command. It stops at the first refusal, retaining the
original refusal code and path in the `world check` envelope. Success returns the ordinary
pack-build result. Generated worlds use this fixed two-stage route before web generation and
browser replay, avoiding a second toolchain process without skipping either validation.

The web command copies prebuilt assets plus a caller-provided artifact, map and presentation into
`--out`, with the package's LICENSE and THIRD_PARTY_NOTICES.txt, because the bundles redistribute
third-party code. `--test` selects the game target's feedback/quest harness. Generation does not install
dependencies, launch a browser, mutate the pack or contact a service. Browser replay remains the
game-target template's responsibility. A page that plays by itself, with no world behind it, can't
keep a secret, so a thing whose photo, recording or film the pack carries says there only "You can
open this in the world.", on the map and when a player interacts with it ([what is left out](../../simulator/docs/cli.md#published-copies)).

The package journey installs the tarball offline in an empty temporary project, executes the real
fixture brief check, generation and build, checks a winning walkthrough and verifies both web variants.

Bundled dependency notices come from emitted modules. The snowball-stemmers 0.6.0 npm tarball omits its license; the distribution includes the authentic upstream BSD-3-Clause notice from the pinned source in the provenance inventory, alongside its declared ISC metadata. The PostgreSQL English stopword copyright and license are also retained.
