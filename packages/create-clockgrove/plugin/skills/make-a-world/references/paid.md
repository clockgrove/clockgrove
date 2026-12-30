# Before the first paid step, in this exact order

1. **Prices.** Run `assetgrove-prices --json`, the packaged read-only adapter to the pinned
   Assetgrove table of core default routes. Use the listed model for the relevant provider and
   operation. Show its price per unit, assumptions and
   listing date. Say what a key buys (the requested artwork or sound), what stays free (playing,
   notes, local look measurements and the graybox), and that no spending happens without a
   forecast the person approves, which becomes that step's limit. Do not ask for the key yet.
2. **World budget.** Write the world's actual next asset specs. If `doctor` reports an add-on
   enabled in developer settings but unavailable in this world, restore only its local
   dependency first: read the pinned version from `node_modules/@clockgrove/assetgrove/package.json`
   and run `npm install --ignore-scripts --save-dev @clockgrove/assetgrove-<name>@<version>`
   from the world root (Assetgrove's add-ons share its version). Commit the manifest and lockfile.
   This restores an existing setting, never changes settings, downloads a model, or spends.
   If that version was never published, the add-on does not support this Assetgrove: ask the
   person to take it out of `extensions` in their own settings file. Do not use
   `assetgrove extensions add <name>` here: it asks for a settings confirmation, which stays at
   step 4. Estimates remain strict about any enabled add-on that still cannot load.
   Run `node <skill>/scripts/budget-estimate.mjs <command> --args <json>` from the world root
   for each next step. It invokes the installed Assetgrove's real, keyless `estimate` path.
   When no provider is configured yet, it uses a disposable estimate-only gateway route outside
   every repository, preserving existing caps, state and enabled add-ons; it leaves developer
   settings absent or byte-identical and deletes that context afterward. Existing providers stay
   authoritative. This is a provisional price forecast, not provider setup or spend approval;
   never execute a plan from this context. The actual provider settings confirmation
   remains step 4, and step 6 recomputes the forecast with those confirmed settings.
   Sum those `forecastUsd` values and round up to whole USD. Suggest that amount and explain the arithmetic
   in terms of their next steps, never a generic allowance. If a usable forecast is unavailable,
   stop this paid path and keep play free. Show any lower existing cap.
   For text-first worlds, ask before changing the profile. Wait for their explicit yes before setting the media budget,
   even for a lower limit. Without agreement leave it alone and continue free.
   For visual worlds no confirmation is needed because this can only tighten spending.
   Set `.assetgrove/profile.json`'s `spend.projectLimitUsd` to the agreed amount (or the existing
   lower amount), preserving other fields, and commit it.
3. **Publish.** Offer a private backup with suggested `<world-slug>` repository name because it
   matches the world and protects their work. With their yes, help them sign in using their own
   terminal and run `create-clockgrove publish --github <owner>/<name>`. Verify success;
   a failed or declined publish blocks paid art and the first Pendulum Objective, never free play.
   Never publish or spend without separate approval for each. Follow [capability requests](requests.md) to offer one separate yes covering capability-only request matching and publication; never include world contents in Clockgrove issues.
4. **Settings.** Suggest a provider-side hard/key spend limit equal to the world budget, with
   per-run/day/work-item caps no higher than that budget. Put them in one request, for example
   `assetgrove settings change --limit provider=vercel-ai-gateway,kind=key-budget,usd=<usd>,period=monthly
   --run-usd <usd> --daily-usd <usd> --work-item-usd <usd>`. It exits 8 and names a request id.
   Let the person confirm that one request with `assetgrove confirm <id>` in their own
   terminal, from the world root, or in the MCP form. Never auto-confirm it.
   A refusal blocks that paid step until resolved.
5. **Key.** Run `node .clockgrove/key-recipe.mjs` from the world root. It reads the portable
   `.clockgrove/assetgrove-key-recipe.json`, captured from Assetgrove's original
   `init` for the scaffold's selected harness. Verify its `harness` matches this session and follow
   its key steps (such as `claude-code.user-scope`). The world's installed, pinned Assetgrove supplies the registration binary;
   the reader resolves `<game>`, `<configDir>` and `<stateDir>` for the current developer using
   Assetgrove's settings resolver, including `ASSETGROVE_CONFIG` and a configured `stateDir`.
   Never commit its resolved output; rerun it at every key setup after a clone or settings change. Never rerun `init` to obtain the recipe after
   budget edits, and never use its `--overwrite` to discard the person's profile. Follow those exact terminal/server-registration instructions and
   reconnect/restart the harness so its Assetgrove server sees the new key. The registered server
   is the world's own Assetgrove, which changes to the world root before it loads anything, so
   the world's add-ons load even when the harness starts in a parent workspace. Register one
   world at a time; reconnect after changing worlds. Only the person's
   own terminal sets the key in that server's environment. Never request, read, echo or store it
   in chat, world files, shell profiles or agent-accessible settings. Do not put a literal key
   in a shell command. Verify with the server's `doctor`, not a separate shell's environment.
6. **Forecast approval.** List what the world already has with
   `assetgrove ls asset://<name>/by-subject/` (`<name>` is the profile's `name`) and show anything
   that could serve instead. Rerun the exact first request's dry-run now that settings are
   confirmed, and show the actual `forecastUsd`. Set the final plan's
   executable cap to that exact amount, without rounding up: pass `--cap <forecastUsd>` on both
   the final dry-run and execution, or the command's equivalent `capUsd` run option. Preserve any
   lower existing cap; if it cannot cover the forecast, stop and reduce the request. Inspect the
   final WorkPlan: `capUsd` must not exceed the forecast amount the person will approve. For
   `plan`/`apply`, set `capUsd` in the JSON file passed to `assetgrove plan --run-options <file>` and verify
   the stored plan carries that cap into `apply`; do not merely edit a printed plan. Show this final capped plan and obtain the person's
   Assetgrove confirmation before executing that same request with the same cap. A confirmation
   alone does not lower `capUsd`. Never inherit the rounded world budget as the execution cap.
   If the request, inputs, options, plan or forecast changes, regenerate the capped plan and get
   fresh approval before executing; never reuse approval or silently raise a cap. After every
   paid step, including failure or cancellation,
   call the Assetgrove server's `spend` MCP tool with
   `{ "action": "status", "profile": "<absolute-world>/.assetgrove/profile.json" }`; report the running project
   total and remaining budget. The server owns access to its settings and ledger. Do not run
   `assetgrove spend status` in the agent shell: the key recipe deliberately denies that shell
   access to the settings and state directories. Keep those deny rules in place. Commit the intended outputs and session record. Picking and
   approving an asset still require the person's own Assetgrove confirmations.

Repeat forecast approval and running totals for each later paid step. Never bypass a refusal.
If the person declines a key, settings, publication or spend, continue with the free world.
