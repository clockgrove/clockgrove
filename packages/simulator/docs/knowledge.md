# How a player can learn an answer

Run `clockgrove pack knowledge --pack pack --evidence evidence.json` before shipping.
Keep the evidence file with the author's notes. It connects the ordered claims of a
[game question](../../domain/docs/game-account.md) to the pack's
[stance claims](../../kernel/docs/stances.md) and physical traces.

```json
{
  "game": "landing",
  "goals": ["arrival", "pier"],
  "traces": ["log", "print"],
  "rules": [
    ["arrival", "boat", "log"],
    ["boat", "red", "sail"],
    ["arrival", "red", "print"]
  ]
}
```

Each rule lists a conclusion followed by all its premises. Repeating a conclusion
gives alternatives. Here the first answer follows from red and a print, or red,
a sail and the log. The second needs the statement pier alone. Use distinct IDs
for traces, stance claims and deductions. List only traces available to the player.

[word-budget]: # (145)

## Reading the report

Each claim lists its minimal true supports. Its `singles` point to individual replies
by actor and zero-based probe index. A `lie-only` claim requires a deliberate lie on
every available route. A `mistaken` claim has a route using false belief but no
sound route. An `unreachable` claim lacks even a false route.

For each subject the check asks every stance character each declared wording as a
question, then separately tries each claim wording as a guess. Each starts fresh.
Only statements actually returned count. A reply's `settles` lists zero-based claim
positions. The probe's list combines everyone asked those words, without traces
or other prompts. The check assumes clues can be combined. It cannot assess
arbitrary conversation, changing history, movement, trace access or notebook validity.

`--max-steps` defaults to 10000 to bound branching. Each reply attempt, conjunction
visited and rule expansion costs one step. If `complete` is false, `stoppedAt`
names the interrupted phase. Lists are partial, supports may still shrink and
unresolved claims are unknown. A probe's own completion flag covers asking alone.

[word-budget]: # (185)
