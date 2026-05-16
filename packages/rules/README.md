# @chrome-review/rules

Rules engine for [`chrome-review`](https://github.com/morgan-coded/Chrome-Review).
Consumes the `ParserReport` produced by
[`@chrome-review/parser`](https://www.npmjs.com/package/@chrome-review/parser)
and emits a `RuleResult` covering permission-diff findings,
remote-hosted-code findings, host-scope overbreadth findings, and
caveats — with HIGH / MEDIUM / LOW confidence tiers.

**Status: UNSTABLE (0.x).** The public API and the tier rules may
change between 0.x versions without a major bump.

This package is a workspace member of chrome-review. For the
user-facing CLI, install [`chrome-review`](https://www.npmjs.com/package/chrome-review)
instead; this package is what that CLI uses internally.

- **Repository:** <https://github.com/morgan-coded/Chrome-Review>
- **Tier rationale:** see
  [`docs/confidence-tiering.md`](https://github.com/morgan-coded/Chrome-Review/blob/main/docs/confidence-tiering.md)
  for the tier-by-tier rationale.

License: MIT.
