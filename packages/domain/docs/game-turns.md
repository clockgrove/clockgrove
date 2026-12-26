# Alternating turns

With `turns: "alternating"`, the first player acts first when play begins. A committed
move, mobility action, use or try records `game-turn` for that player. Replay stores the
seat in `lastPlayer`. The next turn follows seating order, skipping players who gave up.
Removing a side seat adjusts the index so the next remaining player keeps their turn.
Across simultaneous games a player can act when they hold at least one turn. The act
affects the shared world and advances every turn they hold, leaving the others in place.
