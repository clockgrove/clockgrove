# Sensitive text

Card numbers and secrets never enter a world. The runtime screens visitor free text before
anything is stored, logged or sent to a model. The recognisers are in
`apps/runtime/src/sensitive-text.ts`; the [ADR](../adr/clockgrove-adr-sensitive-text-recognisers.md)
records why they are built this way.

## What is screened

Every free-text field a visitor sends: speech, emotes, whispers, Talk, attempts in their own
words, conversation titles, way-back place names, media search words and message IDs. This covers private [games](../world-and-play.md#game), the shared
space and member conversations. It applies over HTTP and over `/mcp`, whose tools reach the same
HTTP doors.

An app’s action or world-start `key` identifies a call. Only this field skips the payment-card
check. Bank accounts, private keys and API keys are still screened. The runtime keeps only a
hash of the key for replay. Its text stays out of tables, retry tokens, logs and traces.
Player words and names still receive every check, even on a keyed call.

## What counts

Text is normalised with NFKC first, so full-width digits count.

- **Payment card** (`payment-card`): digit groups joined by spaces or tabs, or by one hyphen.
  Any run of whole groups with as many digits as some card type in `card-validator` takes (12
  to 19) that passes it (issuer range, length and Luhn checksum) is a hit. A card number followed by an expiry date still hits; a
  single 30-digit number does not. The chain must stand apart: one joined to a letter, digit or
  underscore, directly or by a hyphen, is part of an id (a random UUID can hold a valid run) and
  is not a card.
- **Bank account** (`bank-account`): an IBAN, compact or in groups separated by spaces, in any
  letter case, that passes `ibantools` (country length and mod-97 checksum).
- **Private key** (`private-key`): a PEM armour header for a private key (plain, RSA, EC, DSA,
  OpenSSH or encrypted) or for a PGP private key block. Its value is the whole block, whitespace
  removed: the header through its footer, or to the end of the text.
- **API key** (`api-key`): a published provider shape with a fixed prefix and length, standing as
  a whole word. For example, `AKIA` followed by 16 upper-case letters or digits for an AWS access
  key ID. The table covers AWS, GitHub, GitLab, Slack, Stripe, Google, OpenAI, Anthropic, npm,
  Hugging Face and SendGrid.

A long number that happens to pass a card checksum is refused. That is accepted.

## The refusal

The request fails with HTTP 422 and this body:

```json
{ "error": "sensitive-text", "category": "payment-card", "reason": "That looks like a payment card number, so nothing was sent or kept. Leave it out and try again." }
```

`category` is one of the four above, and `reason` is a fixed sentence for it. No turn is spent.
Nothing is stored, logged or sent to a model, and the detail is never echoed back.

## Pack exemption

Text the author wrote into the pack never counts. A hit is ignored when the same recognisers
find the same normalised value in any string of the world's installed pack (each resource
decoded as the pack reader decodes it). A code that
belongs to a puzzle works.

## No switch and no model

The screen covers guest and member requests. A
request's caller-sent ids that hold a hit are left out of its log record, and a shared command
that holds a hit is never put in a retry token.

The screen cannot be turned off. It needs no model and works with models off.

## Not yet

Phone numbers, emails, home addresses and real names are judged by a model in
[personal details](personal-details.md). This screen still needs no model.
