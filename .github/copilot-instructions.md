# Clockgrove repository instructions

Follow [`AGENTS.md`](../AGENTS.md): start from its Documentation map, then `README.md` and `docs/clockgrove-documentation-index.md`.

- Pendulum (`clockgrove/pendulum`) develops this repository through Issues and pull requests; its one workflow is `.github/workflows/pendulum.yml`. Add no other tool-orchestration workflow, vendored tool code or secret.
- Agent skills live in `.agents/skills/`. Where a skill and a repository doc differ, the doc wins.
- Copilot Memory and agent-session state are derived context. Check consequential claims against the current code, specifications and ADRs.
- Models and tools propose; canonical mutation passes Clockgrove's typed authorization and validation.

[word-budget]: # (100)
