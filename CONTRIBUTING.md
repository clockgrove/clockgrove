# Contributing to Clockgrove

Until 1.0, Clockgrove accepts no pull requests from outside contributors. Issues are welcome, and so are private security reports ([SECURITY.md](SECURITY.md)). The rules below are how the maintainers work; they apply to everyone after 1.0.

Clockgrove is licensed under the [MIT License](LICENSE). By opening a pull request you license your contribution under it and confirm you have the right to.

[word-budget]: # (63)

## Before you start

- Set up a checkout with the [quick start](README.md#quick-start), then the tools and checks in the [development runbook](docs/runbooks/development.md#tools).
- Read [AGENTS.md](AGENTS.md) for the repository rules. They apply to human and agent contributors alike.
- Use the commands in [docs/runbooks/development.md](docs/runbooks/development.md) and the test rules in [docs/runbooks/testing.md](docs/runbooks/testing.md).
- Keep within the [clean-room and publication boundary](#clean-room-and-publication-boundary). Code, data or assets that are not original Clockgrove work need a [provenance.json](provenance.json) entry with source, license and reason. npm dependencies are covered by the SBOM instead.

[word-budget]: # (84)

## Clean-room and publication boundary

- Clockgrove is independently developed. Never copy private source, repository history, credentials, data, prompts, proprietary assets or artifacts from unrelated projects or employers.
- Write every file as if it is public. Personal deployment details, private account or recovery information and unpublished working history do not belong here.

[word-budget]: # (53)

## Issues

Search existing issues, then file one with the matching form. The [delivery record rules](AGENTS.md#delivery-record) govern issue metadata:

- Each issue has a native type: `Feature` for a product capability, `Task` for maintenance, investigation or qualification, `Bug` for a standalone defect. Labels never classify.
- Each open issue has exactly one priority label: `P0`, `P1` or `P2`.
- The Objective form and the `pendulum:objective` label are only for new product work from a wave plan; maintainers apply the label. Everything else is a plain `Bug`, `Task` or `Feature` issue.

[word-budget]: # (90)

## Pull requests

- Reference the issue the pull request resolves (`Fixes #123`) and keep to that one outcome.
- Answer the six questions of [the design checklist](docs/runbooks/design-checklist.md) in the description, with `file:line` evidence.
- Run `pnpm format`, then `pnpm check`, `pnpm test` and `pnpm run verify:docs`, plus any command the runbooks require for the area. Report the commands and their results.
- A new rule for games goes in the living path, the world kernel in `packages/kernel`, in the family of acts it belongs to, never in the old private-game engine, which only shrinks.
- Keep a document within its word budget, the `[word-budget]: # (N)` line at its end, which the rendered page hides. `pnpm check` refuses a document that is over its budget or loses it.
- Never include credentials, secrets, personal data or private source in an issue, pull request or commit.

[word-budget]: # (146)

## Security

Report a suspected vulnerability privately, as [SECURITY.md](SECURITY.md) describes, never in a public issue or pull request.

[word-budget]: # (18)
