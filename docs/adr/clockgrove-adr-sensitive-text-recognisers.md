# ADR: Sensitive-Text Recognisers in the Runtime

**Status:** Accepted  
**Version:** 1.0
**Date:** December 22, 2026
**Applies to:** implementation Wave 9 and later (every visitor free-text door of the world runtime)  
**Scope:** Refusing payment card numbers, bank account numbers, private keys and API keys before they enter a world (issue #1888)

---

## Decision

The runtime recognises sensitive details in visitor free text with
`apps/runtime/src/sensitive-text.ts`. It is pure code: no model, no network and no switch. The
contract is in [Sensitive text](../protocols/sensitive-text.md).

- **Payment cards** use `card-validator` (Braintree, MIT, with its dependency `credit-card-type`,
  MIT). Its `number` check covers issuer ranges, lengths per issuer and the Luhn checksum, which
  are data we should not maintain by hand.
- **Bank accounts** use `ibantools` 4.3.9 (MPL-2.0). Later releases declare `MIT or MPL-2.0`,
  which is not an SPDX expression, so the licence allowlist refuses them. `isValidIBAN` checks
  the country's length, its BBAN shape and the mod-97 checksum.
- **Private keys** are recognised by their armour header, and **API keys** by a table of fixed
  provider prefixes and lengths. Both are written by hand, because they are fixed strings.

Both libraries are pinned exactly in `apps/runtime`, have no install script and bundle for
Workers. The recogniser lives in `apps/runtime` because `packages/contracts` and
`packages/application` may not import npm packages.

## What we looked at

- **secretlint rule presets:** the rules run only inside secretlint's lint engine and report
  through its rule context. They offer no callable recogniser that takes a string and returns
  hits, so the runtime and its Workers bundle cannot use them directly.
- **gitleaks:** a Go program with a TOML rule set. It cannot run in the runtime or the Workers
  bundle; copying its rules would still mean a hand-kept table.
- **Hand-written card and IBAN checks:** short, but issuer ranges and country lengths change.
  The two libraries keep them current.

## API-key sources

Each prefix and length comes from the provider's own documentation:

- AWS IAM User Guide, unique ID prefixes for access key IDs.
- GitHub Docs, authentication token formats, including fine-grained personal access tokens.
- GitLab Docs, token overview (personal access token prefix).
- Slack API Docs, token types.
- Stripe Docs, API keys (secret and restricted keys).
- Google Cloud Docs, API keys.
- OpenAI Platform Docs, project, service account and admin keys.
- Anthropic API Docs, API keys and Admin API keys.
- npm Docs, access tokens.
- Hugging Face Docs, user access tokens.
- Twilio SendGrid Docs, API keys.

## Consequences

A long number that happens to pass a card checksum is refused. That is accepted. Text the
author wrote into the pack is exempt, so a code that belongs to a puzzle still works. A new
provider format needs one row in the table and a note here. Phone numbers, email addresses,
postal addresses and real names are out of scope for this decision.
