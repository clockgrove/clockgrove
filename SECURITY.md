# Security policy

## Report a vulnerability privately

Never report a suspected vulnerability in a public issue, pull request or discussion. Use GitHub's [private vulnerability reporting](https://github.com/clockgrove/clockgrove/security/advisories/new). It opens a draft security advisory that only you and the maintainers can see.

## What to include

- the commit you tested, and the affected component or path;
- steps that reproduce the problem, with synthetic data;
- the expected and the observed behavior;
- the impact, for example what an attacker could read, change or deny.

The maintainers acknowledge the report and agree next steps with you in the advisory. Allow time for a fix before any public disclosure.

## Never post secrets or personal data

Never post secrets, credentials, tokens or personal data, yours or anyone's, in an issue, pull request, commit or report. Use synthetic values. If a secret was exposed, name it and where in the private report, without its value, so the maintainers can revoke it.

## Supported versions

Starting with 1.0.0, only the latest stable release of each public npm package receives
security fixes. We ship fixes in a new release and do not backport them to older versions.
The 0.x releases have no supported line. Include the package version or commit you tested
in your report.
