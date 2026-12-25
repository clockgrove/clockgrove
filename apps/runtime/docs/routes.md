# Groups of routes

What the server answers over HTTP is a file per group of routes, so features that each add some merge
side by side.

[word-budget]: # (27)

## Where things are

In `apps/runtime/src/routes/`:

| File | What it holds |
| --- | --- |
| `groups/<id>.ts` | A group's paths, methods, rights, log events and handlers |
| `groups.ts` | One line per group, sorted by the formatter |
| `group.ts` | What a group, a route and a right are |
| `registered.ts` | Finds the one route for a method and whole path |
| `visitor-read.ts` | The steps every read by a visitor shares |
| The other files | What several groups share |

`worker.ts` keeps what every route goes through: its one log record, audited reads, world commands,
the screens on a player's words, and the answers to failures.

[word-budget]: # (118)

## Adding a group

1. Write its file. It adds its id to `RouteGroups` and exports `<id>Routes`. `news.ts` is a short one
   to copy, `plots.ts` for a visitor's read.
2. State each route's `right`: a grant, or what is checked instead. Without one it doesn't compile. The
   handler is given that right; ask the authenticator for it, not for a grant named again.
3. A port only this group uses is added by its file: to `RouteBindings`, or to `VisitorReads` for a
   visitor's read.
4. Add its line to the list, and run `pnpm format`.

Two routes with one method and path stop the server from starting, so the list's order decides nothing.

[word-budget]: # (113)

## What the check refuses

`scripts/check-route-groups.mjs`, part of `pnpm check`, names the file when the list and directory
differ, a group reads another or the worker's code, or a path, handler, port or read of one group is
in a shared file.

[word-budget]: # (42)
