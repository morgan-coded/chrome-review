# @chrome-review/types

Shared TypeScript type definitions for the [`chrome-review`](https://github.com/morgan-coded/Chrome-Review)
analyzer (`AnalyzerReport`, `ApiUsage`, `ManifestAnalysis`,
`REPORT_SCHEMA_VERSION`, etc.).

**Status: UNSTABLE (0.x).** Field additions, renames, and removals
can occur in any 0.x release. The schema will freeze at 1.0.

This package is a workspace member of chrome-review and is published
primarily so the CLI and sibling library packages can depend on a
single shared type module. Direct consumption by third-party code is
supported but the API is not yet stable; pin an exact version if you
take a dependency.

- **Repository:** <https://github.com/morgan-coded/Chrome-Review>
- **Main CLI:** [`chrome-review`](https://www.npmjs.com/package/chrome-review)
  (unscoped) — install this for the user-facing analyzer.
- **Schema versioning:** see
  [`packages/cli/README.md`](https://github.com/morgan-coded/Chrome-Review/blob/main/packages/cli/README.md)
  "Schema versioning" for `REPORT_SCHEMA_VERSION` policy.

License: MIT.
