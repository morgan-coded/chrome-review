# @chrome-review/parser

Static parser for unpacked Manifest V3 Chrome extensions. Manifest
parsing, entry-point resolution, HTML `<script src>` scanning, and
AST-based `chrome.*` / `browser.*` API-usage extraction. Part of
[`chrome-review`](https://github.com/morgan-coded/Chrome-Review).

**Status: UNSTABLE (0.x).** The public API and the `ParserReport`
shape may change between 0.x versions without a major bump. The JSON
schema of the analyzer report is versioned independently — see
[`packages/cli/README.md`](https://github.com/morgan-coded/Chrome-Review/blob/main/packages/cli/README.md)
"Schema versioning" for details.

This package is a workspace member of chrome-review. For the
user-facing CLI, install [`chrome-review`](https://www.npmjs.com/package/chrome-review)
instead; this package is what that CLI uses internally.

- **Repository:** <https://github.com/morgan-coded/Chrome-Review>
- **Types:** re-uses [`@chrome-review/types`](https://www.npmjs.com/package/@chrome-review/types).

License: MIT.
