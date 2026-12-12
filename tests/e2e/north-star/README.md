# North-star fixture journeys

Run `pnpm test:e2e:north-star` with the [local PostgreSQL toolchain](../../../docs/runbooks/database.md). The command runs the native scripted and model-off journeys and the seeded scenario tests without a browser. For an interactive starting point use `pnpm dev:world --scenario showcase`.

Set `NORTH_STAR_TRACE_DIR` to a private directory outside the checkout to keep `scripted.json` and `model-off.json`. These files contain inspector evidence from disposable timelines. IDs refer to the worlds created during that invocation. Validation happens during the run even when no files are retained.

| Route | Evidence |
| --- | --- |
| scripted | Captured weather, scripted model responses and a captured MCP receipt, with a paired no-teaching control. |
| model-off | Provider transport disabled. The keeper responds to captured rain, Why explains the routine decision, and perception creates an episode and belief. The trace declares abstentions for activities requiring model participation or its output. |
| production-demo | Declared only. Live providers, the observation feed and live MCP lookup await hosted qualification in #951. The local suite permits zero live requests. |
