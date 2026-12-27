# World, player, time, act, game, invitation

Every world is built from six ideas. A town, a farm of one's own, a cave for two and a card game
at a tavern table are described in these words and built on the same code. The words are defined
here and nowhere else.

## World

A world is a pack and its record. The pack says what the place is when it begins, and the record
says everything that has happened there since. One kernel runs every world. A world says who may
enter: anyone, those invited, or one person.

The town lets anyone in, the cave lets in the two who were invited, and the farm lets in its owner.

## Player

A player is a person, an assistant acting for a person, or an AI player. Each has a body in the
world: it is somewhere, it can carry things, and others there can notice it. A guest is a player
who came without an account.

## Time

Each world has one clock, and everything in the world goes by it. The world sets the clock in one
of two ways: time runs on its own, or time moves with play.

A farm's turn is a visit, not a move. The world keeps time while you're gone.

Crops grow, shops close and rain falls whether or not anyone is there. Time waits for a player only
in a world whose clock is set to move with play: there it moves when someone acts, and stands still
between acts.

## Act

An act is something a player does in the world, such as walking to the gate or watering a bed. Every
act has a length in world time. Reading has none: looking around, checking the score and asking why
cost nothing. Talk among players has none either.

## Game

A game is something players play inside a world. It says who is in it, how they take turns if they
do, who it waits for, and how it ends, which may be a win, a loss or neither. It has no clock of its own. The card game is a game in the
town: it can wait for the player whose go it is while the town around it carries on. A world needs no
game in it.

## Invitation

An invitation is how a person gets into a world or a game that isn't open to them already. The
same idea serves both: a neighbour asked to the farm, or a fourth player asked to the cards.

## Several players

Time follows play: when several players share a world whose clock moves with play, anyone's act moves
it, for all of them. Nobody waits for anyone else before acting. To skip ahead, over a night or a
quiet week, needs every player's word. Waiting for each other is never how the world works; it is a
turn rule that a game declares, and it binds only the players in that game.

## Words with no special meaning

"Turn" is plain English: a visit to the farm, or a player's go in a card game. It is never a unit of
time. Copy, seat, beat and table are not defined terms either. Use them as anyone would, and don't
give them a meaning of their own: `pnpm check` refuses a document under `docs/` or a package's
`docs/` that does.

## What is not built yet

This page says what the words mean, for new work to be built to. The contracts below say what runs
today. [Games](../packages/domain/docs/games.md) have players, endings and scores. A clock that
[moves with play](protocols/time-with-play.md) is built for private worlds. Skipping ahead when several
players share one is not built yet in the living world.

The private-game engine in `packages/simulator` is being retired. Add nothing to it.

## Documents that use these words

Each document here explains how time, turns, private games or guests work in one part of Clockgrove.
It links to this page and repeats none of its definitions. One that only mentions them in passing, a
decision record or a wave plan is not listed, nor is one whose only times are real-world limits, such
as when a credential expires. Keep the list sorted; `pnpm check` refuses a listed document that
doesn't link here.

- [README.md](../README.md): the fixture world's clock, moved from the command line
- [apps/media-desk/docs/media-desk.md](../apps/media-desk/docs/media-desk.md): pictures, sound and radio plays of a player's turns
- [apps/runtime/README.md](../apps/runtime/README.md): clock controls
- [docs/policy/ai-content-disclosure.md](policy/ai-content-disclosure.md): how a private game labels an AI's ruling
- [docs/protocols/answer-grounding.md](protocols/answer-grounding.md): the revision a Talk turn's answer rests on
- [docs/protocols/capabilities.md](protocols/capabilities.md): what an actor may call in a turn
- [docs/protocols/captured-observations.md](protocols/captured-observations.md): a report's wall time as world time
- [docs/protocols/changesets.md](protocols/changesets.md): when a branch's clock may not advance
- [docs/protocols/channels.md](protocols/channels.md): which Talk turns may send a reply
- [docs/protocols/cognitive-events.md](protocols/cognitive-events.md): ties that fade up to the end of a command
- [docs/protocols/consolidation.md](protocols/consolidation.md): memory upkeep by the simulated day
- [docs/protocols/context-assembly.md](protocols/context-assembly.md): what a Talk turn is given, and turns a mute holds
- [docs/protocols/conversation-fibers.md](protocols/conversation-fibers.md): how a Talk turn recovers
- [docs/protocols/conversations.md](protocols/conversations.md): Talk sessions, messages and turns
- [docs/protocols/decision-shadow.md](protocols/decision-shadow.md): judging whether a turn was needed
- [docs/protocols/diff.md](protocols/diff.md): the clocks of two compared previews
- [docs/protocols/game-target.md](protocols/game-target.md): a game with no running clock, and how it advances
- [docs/protocols/gazette.md](protocols/gazette.md): a day's paper, and how guests read it
- [docs/protocols/guest-talk.md](protocols/guest-talk.md): how a guest talks with a resident
- [docs/protocols/learning.md](protocols/learning.md): when a learned policy expires
- [docs/protocols/living-yard-observation.md](protocols/living-yard-observation.md): reading the clock, the day and its feed
- [docs/protocols/mcp.md](protocols/mcp.md): an endpoint that lets guests in without credentials
- [docs/protocols/mcp/effect-ledger.md](protocols/mcp/effect-ledger.md): a Talk turn's share of remote calls
- [docs/protocols/mcp/guest-play.md](protocols/mcp/guest-play.md): the one set of tools guests play any world with
- [docs/protocols/mcp/older-tools.md](protocols/mcp/older-tools.md): the tools before them, and what does their work now
- [docs/protocols/mcp/owner-events.md](protocols/mcp/owner-events.md): world journal entries, runtime interventions, model failures and spending
- [docs/protocols/mcp/research.md](protocols/mcp/research.md): a Talk turn that waits for a remote call
- [docs/protocols/mcp/token-authentication.md](protocols/mcp/token-authentication.md): who must show a token, and the exception for guests
- [docs/protocols/mcp/visitor-events.md](protocols/mcp/visitor-events.md): telling a player what happens, and when a game ends
- [docs/protocols/mcp/writes.md](protocols/mcp/writes.md): who approves a Talk turn's write
- [docs/protocols/media-desk.md](protocols/media-desk.md): sound for private games and shared-space turns
- [docs/protocols/notebook.md](protocols/notebook.md): what a player perceived and was told
- [docs/protocols/perception-feed.md](protocols/perception-feed.md): who is here, and when a visitor counts as away
- [docs/protocols/personal-details.md](protocols/personal-details.md): the check on players' words, private games included
- [docs/protocols/preview.md](protocols/preview.md): a stopped preview's clock
- [docs/protocols/private-games.md](protocols/private-games.md): private games over HTTP
- [docs/protocols/private-games/actions.md](protocols/private-games/actions.md): what a player may do, and what each act names
- [docs/protocols/private-games/answers.md](protocols/private-games/answers.md): what an answer to a turn says
- [docs/protocols/private-games/assists.md](protocols/private-games/assists.md): help that takes no turn
- [docs/protocols/private-games/carry-on.md](protocols/private-games/carry-on.md): a pass to go on in another app
- [docs/protocols/private-games/caves.md](protocols/private-games/caves.md): caves for one or several
- [docs/protocols/private-games/characters.md](protocols/private-games/characters.md): talking to characters, and the turn it takes
- [docs/protocols/private-games/client-calls.md](protocols/private-games/client-calls.md): playing a turn from a program, and the owner's record of calls
- [docs/protocols/private-games/copy.md](protocols/private-games/copy.md): copying a game up to a turn
- [docs/protocols/private-games/deploy-files.md](protocols/private-games/deploy-files.md): serving private games from a deployed world
- [docs/protocols/private-games/expeditions.md](protocols/private-games/expeditions.md): what uses up the light, and what takes no turn
- [docs/protocols/private-games/hosted.md](protocols/private-games/hosted.md): a deployed world's games and guest tokens
- [docs/protocols/private-games/list.md](protocols/private-games/list.md): the owner's list of games
- [docs/protocols/private-games/media.md](protocols/private-games/media.md): bringing in a photo or recording, and which acts take a turn
- [docs/protocols/private-games/model-costs.md](protocols/private-games/model-costs.md): what a private game cost
- [docs/protocols/private-games/model-requests.md](protocols/private-games/model-requests.md): reading what a private game asked a model
- [docs/protocols/private-games/narrator.md](protocols/private-games/narrator.md): the voice a private game is told in
- [docs/protocols/private-games/news.md](protocols/private-games/news.md): news while a player is away
- [docs/protocols/private-games/perceptions.md](protocols/private-games/perceptions.md): following what a player notices
- [docs/protocols/private-games/play-together.md](protocols/private-games/play-together.md): inviting, joining and leaving
- [docs/protocols/private-games/programs.md](protocols/private-games/programs.md): programs that play for guests
- [docs/protocols/private-games/referee.md](protocols/private-games/referee.md): acts in a player's own words, and which take a turn
- [docs/protocols/private-games/refusals.md](protocols/private-games/refusals.md): refused acts, which take no turn
- [docs/protocols/private-games/requests.md](protocols/private-games/requests.md): reading, acting, undoing and starting over
- [docs/protocols/private-games/start-and-resume.md](protocols/private-games/start-and-resume.md): how a guest starts a game, and how long it lasts
- [docs/protocols/private-games/storage-and-limits.md](protocols/private-games/storage-and-limits.md): how many turns and games are kept
- [docs/protocols/private-games/together.md](protocols/private-games/together.md): acts that take two in a private game
- [docs/protocols/private-worlds.md](protocols/private-worlds.md): starting, entering and leaving a world of one's own
- [docs/protocols/realtime-projection.md](protocols/realtime-projection.md): world time sent as decimal strings
- [docs/protocols/rules.md](protocols/rules.md): rules that fire as time advances
- [docs/protocols/runs.md](protocols/runs.md): the attempts at a Talk turn
- [docs/protocols/runtime-world-commands.md](protocols/runtime-world-commands.md): clock commands and overdue work
- [docs/protocols/scene-protocol.md](protocols/scene-protocol.md): world time on the wire
- [docs/protocols/scene-semantic-validation.md](protocols/scene-semantic-validation.md): the day and hour worked out from world time
- [docs/protocols/sensitive-text.md](protocols/sensitive-text.md): the screen on players' words, private games included
- [docs/protocols/settings.md](protocols/settings.md): which media a guest may be shown
- [docs/protocols/shared-contracts.md](protocols/shared-contracts.md): the order of scheduled work
- [docs/protocols/time-with-play.md](protocols/time-with-play.md): the clock that moves with play, act lengths and waits
- [docs/protocols/timelines.md](protocols/timelines.md): the clock of a fork
- [docs/protocols/undo.md](protocols/undo.md): taking back a player's last act in a private world
- [docs/protocols/usage.md](protocols/usage.md): what a paused world refuses
- [docs/protocols/visitor-anchors.md](protocols/visitor-anchors.md): how visitors and guests enter and move
- [docs/protocols/world-graph.md](protocols/world-graph.md): what was true at a given time
- [docs/protocols/world-news.md](protocols/world-news.md): what a player may be told of while away
- [docs/protocols/world-presentation.md](protocols/world-presentation.md): rain and marks shown as they are at the scene's time
- [docs/runbooks/database.md](runbooks/database.md): the stored clock policy
- [docs/runbooks/development.md](runbooks/development.md): a local world's clock and recorded rulings
- [docs/runbooks/infrastructure.md](runbooks/infrastructure.md): deploying private games
- [docs/runbooks/journal-replay.md](runbooks/journal-replay.md): clock changes in the journal
- [docs/runbooks/runtime.md](runbooks/runtime.md): running a world's clock
- [docs/runbooks/testing.md](runbooks/testing.md): the clock each test's world starts with
- [examples/world-packs/bellwater/README.md](../examples/world-packs/bellwater/README.md): a cave for one or two
- [examples/world-packs/shared-lighthouse/README.md](../examples/world-packs/shared-lighthouse/README.md): a world open to guests
- [packages/client/README.md](../packages/client/README.md): the client's clock and private-game calls
- [packages/create-clockgrove/plugin/skills/make-a-world/references/storytellers.md](../packages/create-clockgrove/plugin/skills/make-a-world/references/storytellers.md): programs that play for guests
- [packages/create-clockgrove/plugin/skills/make-a-world/references/text.md](../packages/create-clockgrove/plugin/skills/make-a-world/references/text.md): writing and checking a private living world with points and a winning ending
- [packages/domain/docs/commons.md](../packages/domain/docs/commons.md): the record of guests' plots, rooms and votes
- [packages/domain/docs/component-composition.md](../packages/domain/docs/component-composition.md): the form world time takes
- [packages/domain/docs/ecology.md](../packages/domain/docs/ecology.md): water settled up to now, and work done on a schedule
- [packages/domain/docs/environment.md](../packages/domain/docs/environment.md): the length of a day and its phases
- [packages/domain/docs/games.md](../packages/domain/docs/games.md): games in a living world, their players, endings and scores
- [packages/domain/docs/lifecycle.md](../packages/domain/docs/lifecycle.md): ages, seasons and lifespans
- [packages/domain/docs/people.md](../packages/domain/docs/people.md): when someone who worked is rested
- [packages/domain/docs/plots.md](../packages/domain/docs/plots.md): growth settled up to now
- [packages/domain/docs/private-holdings.md](../packages/domain/docs/private-holdings.md): hands and roles only their holder knows
- [packages/domain/docs/rules.md](../packages/domain/docs/rules.md): a trigger that fires on a schedule
- [packages/domain/docs/spatial.md](../packages/domain/docs/spatial.md): staying in a place for a set time
- [packages/domain/docs/surfaces.md](../packages/domain/docs/surfaces.md): marks that heal with time
- [packages/domain/docs/trades.md](../packages/domain/docs/trades.md): offers a visitor makes and answers
- [packages/domain/docs/utility.md](../packages/domain/docs/utility.md): evidence that counts only from its time on
- [packages/kernel/docs/beliefs.md](../packages/kernel/docs/beliefs.md): how long an adopted policy lasts
- [packages/kernel/docs/carrying.md](../packages/kernel/docs/carrying.md): what a visitor can carry, private games included
- [packages/kernel/docs/characters.md](../packages/kernel/docs/characters.md): how long a talk holds a character
- [packages/kernel/docs/commons.md](../packages/kernel/docs/commons.md): guests' plots, rooms and votes
- [packages/kernel/docs/containment.md](../packages/kernel/docs/containment.md): needs and growth settled up to a change of shelter
- [packages/kernel/docs/ecology.md](../packages/kernel/docs/ecology.md): the order of growth, spoilage and weather at one time
- [packages/kernel/docs/environment.md](../packages/kernel/docs/environment.md): day, night and weather
- [packages/kernel/docs/examining.md](../packages/kernel/docs/examining.md): what looking closely at a thing tells, and who sees it
- [packages/kernel/docs/executor.md](../packages/kernel/docs/executor.md): acts that leave the clock where it was
- [packages/kernel/docs/lifecycle.md](../packages/kernel/docs/lifecycle.md): births, ages and deaths that fall due
- [packages/kernel/docs/live-world.md](../packages/kernel/docs/live-world.md): needs settled up to the world's clock
- [packages/kernel/docs/orders.md](../packages/kernel/docs/orders.md): characters sent off with an order, and when word comes back
- [packages/kernel/docs/relationships.md](../packages/kernel/docs/relationships.md): feelings that fade with time
- [packages/kernel/docs/rules.md](../packages/kernel/docs/rules.md): the order of rules that fire at one time
- [packages/kernel/docs/scheduler.md](../packages/kernel/docs/scheduler.md): catching up on time that has passed
- [packages/kernel/docs/spatial-movement.md](../packages/kernel/docs/spatial-movement.md): the time a move takes
- [packages/kernel/docs/surfaces.md](../packages/kernel/docs/surfaces.md): marks that heal as time passes, and where an advance stops
- [packages/kernel/docs/tell.md](../packages/kernel/docs/tell.md): promises with a deadline
- [packages/kernel/docs/together.md](../packages/kernel/docs/together.md): acts that take two
- [packages/kernel/docs/utility-decisions.md](../packages/kernel/docs/utility-decisions.md): decisions that move the clock or leave it
- [packages/kernel/docs/visitor-senses.md](../packages/kernel/docs/visitor-senses.md): what a visitor senses, private games included
- [packages/kernel/docs/wellbeing.md](../packages/kernel/docs/wellbeing.md): needs that bring a decision forward
- [packages/model-gateway/docs/model-gateway.md](../packages/model-gateway/docs/model-gateway.md): how long a Talk turn may wait for a model
- [packages/simulator/docs/away-report.md](../packages/simulator/docs/away-report.md): what happened while a player was away
- [packages/simulator/docs/breakage.md](../packages/simulator/docs/breakage.md): breaking and mending in private games
- [packages/simulator/docs/cli.md](../packages/simulator/docs/cli.md): checking that a private game can be won
- [packages/simulator/docs/genesis.md](../packages/simulator/docs/genesis.md): a world's first moment
- [packages/simulator/docs/in-page-host.md](../packages/simulator/docs/in-page-host.md): advancing a world inside a page
- [packages/simulator/docs/made-worlds.md](../packages/simulator/docs/made-worlds.md): checking that a made world can be won
- [packages/simulator/docs/private-game.md](../packages/simulator/docs/private-game.md): private games
- [packages/simulator/docs/rounds.md](../packages/simulator/docs/rounds.md): orders settled together
- [packages/simulator/docs/scenarios.md](../packages/simulator/docs/scenarios.md): advancing time in a scenario
- [packages/simulator/docs/structures.md](../packages/simulator/docs/structures.md): buildings in private games
- [packages/simulator/docs/world-brief.md](../packages/simulator/docs/world-brief.md): authoring encounters played by turns
- [packages/testkit/docs/soak.md](../packages/testkit/docs/soak.md): a year run day by day and in larger steps
- [packages/world-pack-sdk/docs/collections.md](../packages/world-pack-sdk/docs/collections.md): an actor's one command a turn
- [packages/world-pack-sdk/docs/ecology-envelopes.md](../packages/world-pack-sdk/docs/ecology-envelopes.md): a window measured in world time
- [packages/world-pack-sdk/docs/facts.md](../packages/world-pack-sdk/docs/facts.md): plain facts, and their use in private games
- [packages/world-pack-sdk/docs/source-and-compatibility.md](../packages/world-pack-sdk/docs/source-and-compatibility.md): a pack's clock policy
- [packages/world-pack-sdk/docs/visitors.md](../packages/world-pack-sdk/docs/visitors.md): a pack's guests and private game
- [packages/world-pack-sdk/docs/world-generators.md](../packages/world-pack-sdk/docs/world-generators.md): how many turns the shortest win may take
- [packages/world-toolchain/README.md](../packages/world-toolchain/README.md): winning and playtesting a private game
- [packages/world-toolchain/docs/distribution.md](../packages/world-toolchain/docs/distribution.md): playing private games locally and in evaluations
- [templates/game-target/README.md](../templates/game-target/README.md): when to wait in a standoff, and how it is won or lost
- [templates/play-view/README.md](../templates/play-view/README.md): a web page for guests
- [tests/e2e/north-star/README.md](../tests/e2e/north-star/README.md): a Talk turn that fails partway, and its resends
- [worlds/fixture/README.md](../worlds/fixture/README.md): one weather proposal a turn, and whose Talk turns reach the model
- [worlds/fixture/reference/README.md](../worlds/fixture/reference/README.md): a rule that fires daily, and the order actors are scheduled in
- [worlds/fixture/routines/README.md](../worlds/fixture/routines/README.md): thirty days run day by day or in one go
- [worlds/mirror-room/README.md](../worlds/mirror-room/README.md): rules that fire at set times
- [worlds/playground/README.md](../worlds/playground/README.md): a rule that fires on a schedule
- [worlds/routine-household/README.md](../worlds/routine-household/README.md): a week run day by day or in one go
- [worlds/tallowmere/README.md](../worlds/tallowmere/README.md): a town open to guests
- [worlds/wickerfold/README.md](../worlds/wickerfold/README.md): a village that grows while its players are away
