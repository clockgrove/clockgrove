# The last cue and Bellwater

## Call the curtain

A stagehand must cross the wings and speak the cue for a mechanical curtain.
Let them see the prompt board only when they reach the wings. Keep its words
out of the invitation, opening room and hints. Save this as `curtain.json`
in a private working directory outside the web demo.

```json
{
  "id": "stage.curtain",
  "presentation": {"voice": "Give crisp stage directions.", "media": ["text"]},
  "placements": {"stage.bell": "stage.wings"},
  "policy": {
    "type": "clockgrove.visitor-policy",
    "schemaVersion": 1,
    "entrySpaceId": "stage.dock",
    "spaces": [
      {
        "id": "stage.dock", "name": "Scenery dock",
        "description": "The orchestra tunes up. Slip left to find your cue.",
        "exits": [{"name": "left", "to": "stage.wings", "lit": true}]
      },
      {
        "id": "stage.wings", "name": "Wings",
        "description": "The prompt board reads: Say Gossamer to raise the curtain.",
        "exits": [
          {"name": "right", "to": "stage.dock", "lit": true},
          {"name": "onstage", "to": "stage.boards", "lit": true}
        ]
      },
      {
        "id": "stage.boards", "name": "Footlights",
        "description": "The audience falls silent.",
        "exits": [{"name": "offstage", "to": "stage.wings", "lit": true}]
      }
    ],
    "entities": [{"id": "stage.bell", "name": "Call bell", "article": "the", "description": "The bell marks each entrance."}],
    "actLengths": {"move": 1000},
    "fastenings": [{
      "id": "curtain", "kind": "lock", "on": {"spaceId": "stage.wings", "exit": "onstage"},
      "word": "Gossamer", "withstands": 100
    }],
    "games": [{
      "id": "cue", "name": "The last cue", "about": "Raise the curtain and enter.",
      "space": "stage.dock",
      "players": {"min": 1, "max": 1, "roles": ["world-guest"]},
      "start": {"on": "world"},
      "turns": {
        "acts": ["move"], "pieces": ["stage.bell"], "leaveOnExit": false,
        "phases": [{
          "id": "entrance", "rule": "together", "lengthMs": 1000,
          "waitFor": "everyone", "advance": true, "end": {"count": 1}
        }]
      },
      "hints": [{
        "point": "bow",
        "nudge": "Where would a prompter stand?",
        "pointer": "Look for a board in the wings.",
        "answer": "Go left, speak the word on the board aloud, then go onstage."
      }],
      "score": {"name": "Applause", "points": [
        {"id": "bow", "worth": 1, "when": {"is": "player-in", "space": "stage.boards"}}
      ]},
      "endings": [{
        "id": "encore", "name": "Encore", "how": "Reach the footlights.",
        "says": "The house erupts.", "result": "win",
        "when": {"is": "score", "atLeast": 1}, "world": "stops"
      }]
    }]
  }
}
```

- Any one of the listed roles admits a player. Guests hold both `world-guest`
  and `world-member`. For a company rehearsal set `guests` to false and
  list an owner-assigned role instead. A role name alone grants nobody that role.
- The bell belongs to this game. Each move uses the whole one-second round.
  A together phase waits for everyone, here the single stagehand, then cycles.
  The play clock advances at settlement. Leaving the dock keeps the seat.
- The lock covers the paired exits. Choose 100 kg-force to resist even a strong
  unaided push. Check that the win uses the word. A sealed lock would need a key.
  A spoken cue can be overheard. Never supply the word to another player
  just because it appears in the author's solution.
- Tie the hint ladder to the point so help skips it once earned. Give a
  direction, then a landmark, then the action. Leave delivery to the game's
  screened hint system. The offline check validates declarations and plays
  the route without buying hints.

## Keep a win

Run in a fresh private directory with the draft. Keep the report private too.
Save the ordered steps intact, including player numbers and any outcome choices.
After an edit, build to a fresh path and replay the **old** file against it
before replacing your solution. Expect left, the spoken cue, onstage and
the ending `encore`. Investigate a refusal at the reported step.

```sh
clockgrove pack from-text --brief curtain.json --out curtain-pack --search win > report.json
node -e 'const r = require("./report.json").result; if (r.ending !== "encore") process.exit(1); require("node:fs").writeFileSync("win.json", JSON.stringify(r.walkthrough), {flag:"wx"})'
clockgrove pack walkthrough --pack curtain-pack --game cue --steps "$(cat win.json)"
```

## Bring two players home

Use the complete [Bellwater source](https://github.com/clockgrove/clockgrove/tree/main/examples/world-packs/bellwater)
from a Clockgrove checkout. Work on a private copy. In `resources/policies/visitors.json`
compare the world's `maximumPlayers` with the game's `players` range of one to two.
Keep the second seat open for a join. The tinker's `residentRounds` are a
separate patrol. Every ten seconds the tinker attempts another step, starting
with the key at base. Send player one for it immediately.

Set the shell variable `checkout` to the absolute path of that checkout.
From your private workspace, copy, build and replay the shared solution.

```sh
node -e 'require("node:fs").cpSync(process.argv[1], "bellwater-copy", {recursive:true, force:false, errorOnExist:true})' "$checkout/examples/world-packs/bellwater"
clockgrove pack build --pack bellwater-copy --out bellwater.json
clockgrove pack walkthrough --pack bellwater-copy --game bellwater --steps "$(cat bellwater-copy/walkthrough-two.json)"
```

Look for 27 steps and `home`. Player two joins first. Player one brings
the stone and bell back and drops the bell in the hut. Player two takes it
and hangs it on the hooks. Player one hangs the stone. Describe the trip
only to the traveller unless they tell their partner what happened.

## Prepare the private release locally

Return to the theatre workspace. Check the finished pack. In a clean local
Git repository named `world` on main (use your scaffold for private publishing),
keep the draft, pack and win under a private source directory,
separate from the demo's pack and web output. Only give repository access to
trusted authors. Anyone with the source or its history can read the cue.
Keep reports, transcripts, feedback and credentials outside this checkout.
Review the files and history, including any existing remotes, before proceeding.

```sh
clockgrove pack check --pack curtain-pack
node -e 'const fs = require("node:fs"); fs.mkdirSync("world/curtain"); for (const name of ["curtain.json","curtain-pack","win.json"]) fs.cpSync(name, "world/curtain/"+name, {recursive:true})'
git -C world add -- curtain
git -C world diff --cached --stat
```

After private review commit those files. Check for a clean main and an absent
or matching origin. Prepare only a separately written invitation for players.
Never copy the artifact, solution, policy, logs or source to a public directory.

```sh
git -C world commit -m "Keep the checked theatre and its winning walk"
git -C world status --porcelain
git -C world remote
node -e 'const fs = require("node:fs"); fs.mkdirSync("invitation"); fs.writeFileSync("invitation/README.txt", "The last cue — Can you raise the curtain before your entrance?\n")'
```

Stop here. Publishing needs separate approval for a named **private** repository.
Follow [private publishing](paid.md) from the scaffold root only after approval.
Have the owner supply the publishing token in their terminal environment for
that operation alone. Never ask for it in chat, put it in a URL, command,
file or Git config, or display it. Never include a guest token in the invitation.
