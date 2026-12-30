# Storage and limits

Malformed bodies return 400. Completions allow 1 MiB for multiple escaped model
requests and metrics. Other bodies allow 8 KiB. Excess returns 413. The simulator allows 256
active [turns](../../world-and-play.md#words-with-no-special-meaning). Local and hosted storage allow 1,024 games per world. Starting or copying a game at
capacity returns 409 `world-full`. The server serializes competing updates and assigns
each call its sequence number in the same transaction as the game update.

The server keeps the complete journal from turn 0 until the game expires or the operator retires
the world's private games. A single turn can award many points, so the server imposes
no event count limit that could prevent undo, start over or restart. Refusal history
expires with the game. Read audits accumulate until the operator removes the private
directory. Disk usage and replay time grow with the number of actions, awards and controls.

The store also keeps each game's world as it stands in `game_rows`: one row per thing, one per
held thing and one per thing the elements act on. An act writes only the rows it changed, in the
transaction that saves the journal; a deletion removes the thing's rows the same way. The server keeps the last 8 games played in memory: a look at one
whose journal has not changed is answered from there, and an act moves only what it changed. Any
other game resumes from its journal, not from these rows. The rows are written whole when a game starts and never
rebuilt afterwards.

The separate `mcp.turn-media` collection in `game_rows` keeps one [presentation choice](media.md#turn-pictures-and-sound-in-mcp)
per player with media on. Turning both off, leaving or game expiry removes it.
It is never part of simulation or replay.

Locally, each world has a directory under `$XDG_STATE_HOME/clockgrove/private-games`
(default `~/.local/state/clockgrove/private-games`). The directory name hashes the
resolved pack path, content hash and seed option. Restart with the same
pack and seed to resume. The shared world's temporary database is independent.

Keep both SQLite databases private. `games.sqlite` holds conversation records and journals for a
definition. `visitors.sqlite` holds the installation’s guest signing key, ended tokens, town scopes and keyed living action receipts under `visitors/<installation>/`.
Removing a game directory leaves guest credentials usable in the installation’s living worlds.
