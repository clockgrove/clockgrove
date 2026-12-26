# Player activity in a game

A side game can set `abandonAfterMs` to a positive whole number of simulation milliseconds.
On settlement the acting player's seat renews first. Anyone inactive for that interval
since joining or last acting abandons their seat, even if their body remains present.
An open ordered turn or sealed round suspends inactivity checks while the game waits on it.
Without this setting only giving up abandons a seat.

The player field `activeAt` records simulation time. Replay applies `game-active` to renew it and `game-inactive` to give up the seat.

[word-budget]: # (76)
