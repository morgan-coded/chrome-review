# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
This project adheres to semver during and after 1.0; during 0.x the
`--json` schema is explicitly marked UNSTABLE (see
[`packages/cli/README.md`](./packages/cli/README.md) "Schema versioning")
and additive fields are permitted without a minor bump.

## 0.1.0 — ready for release (not yet on npm)

Prepared as the first public release. Package metadata, LICENSE,
`files` allowlists, and the release runbook in
[`docs/release.md`](./docs/release.md) are all in place; the first
`npm publish` from a maintainer machine has not yet happened. Once it
does, the release date is added when the first publish happens.

Packages ready to ship at this version:

- `chrome-review` — the CLI. `npx chrome-review <path-or-github-url>`.
- `@chrome-review/parser` — manifest + AST + entry-point analyzer.
- `@chrome-review/rules` — permission-diff, remote-code, host-scope.
- `@chrome-review/types` — shared TypeScript types + `REPORT_SCHEMA_VERSION`.

### Features

- **Permission-to-usage diff** across the Manifest V3 permission
  family. `declared_and_used` / `declared_no_evidence` /
  `declared_manifest_wired` / `undeclared_but_used` /
  `declared_unknown_family` with HIGH / MEDIUM / LOW confidence
  tiers. Twenty-five supported families including `webRequest` with
  the MV3 `webRequestBlocking` deprecation note, `unlimitedStorage`
  declarative-only, and the `clipboardRead`/`clipboardWrite`
  partial-coverage families.
- **Remote-hosted-code detection** covering eight shapes: HTML
  `<script src>` remote, `eval` / `Function` constructor,
  dynamic `import()` (literal + template remote), `fetch → eval`
  / `fetch → Worker(Blob)` dataflow, `setTimeout` / `setInterval`
  string arg, `document.write` with embedded remote script, and
  remote `importScripts` / `new Worker`. HIGH requires a static
  dataflow link from a network source to an execution sink.
- **Host-permission scope analysis.** Observed-scope signals from
  `content_scripts.matches`, parsed `declarativeNetRequest` rule
  resources, and network URL literals (`fetch` / XHR.open /
  WebSocket / EventSource / sendBeacon / importScripts). Tier is
  data-driven (`partially_broader_declared` LOW, `strictly_broader_declared`
  MEDIUM); `activeTab + scripting` and `partiallyAnalyzedFiles`
  both down-weight.
- **`chrome.scripting.executeScript` call-shape extraction** with
  statically-resolved `target`, and — when the target's `tabId`
  is threaded from a surrounding `chrome.tabs.query({url: LITERAL})`
  callback in the same function — contribution of the URL pattern's
  host to observed scope (prefixed `exec:`).
- **Source-map-aware partial-analysis honesty.** Minified files are
  walked (not skipped). When a source map resolves on disk, every
  finding's `loc` is remapped back to the original source via
  `@jridgewell/trace-mapping`. When it doesn't,
  `partiallyAnalyzedFiles` records the specific reason
  (`minified_no_source_map` / `source_map_missing` /
  `source_map_invalid`). `permission-diff` caps HIGH → MEDIUM;
  `host-scope` down-weights MEDIUM → LOW.
- **Aliasing, destructure, cross-module re-export, and returned-alias
  escape detection.** `derivedFrom` tag on every `ApiUsage`:
  `direct`, `local_alias`, `destructure`, `cross_module`,
  `escape_scope`. The escape branch further names the form (eight
  values: `top_level_let`, `top_level_var`, `function_scope`,
  `block_scope`, `rebinding`, `object_property_store`,
  `assignment_binding`, `return_escape`). Rules-engine rationale
  identifies which form triggered the MEDIUM downgrade.
- **GitHub URL ingestion** in the CLI. Three URL shapes
  (`owner/repo`, `owner/repo/tree/ref`,
  `owner/repo/tree/ref/subpath`), codeload tarball fetch via
  Node's native `fetch`, extraction to a tracked temp directory
  with cleanup on every exit path (including SIGINT / SIGTERM /
  `uncaughtException`). `GITHUB_TOKEN` env var lifts the
  unauthenticated rate limit and is required for private repos;
  never logged. Every failure mode has a specific actionable
  message.
- **Side-panel entry-point parsing.** `side_panel.default_path`
  HTML is resolved and its `<script src>` references are walked
  the same way popup / options HTML is handled.

### Other improvements

- **HTML entry-point walker leading-slash resolution.** `<script src>`
  values that start with `/` (e.g.
  `<script src="/sidepanel/script.js">`) now resolve from the
  extension root, matching the manifest parser's own leading-slash
  convention. Before the fix, the walker double-joined the leading
  slash to the HTML's directory and produced broken paths like
  `sidepanel/sidepanel/script.js`. Pinned by a regression-guard
  unit test. The fix also closes a latent bug in the existing
  `real-libraries-xhr-in-sw` corpus entry, whose side-panel HTML
  uses exactly this shape.
- **Local-path input** for the CLI: `npx chrome-review ./path`
  works against a cloned workspace today, and will work against the
  published package once the first `npm publish` ships.

### Schema

- `--json` output is **0.3.1 — UNSTABLE pre-1.0**.
- The schema `$id` encodes the version
  (`https://chrome-review.dev/schemas/report-0.3.1.json`); every
  emitted report carries a required top-level `schemaVersion: "0.3.1"`
  field. A unit test pins the schema `$id`, schema `const`, and the
  `REPORT_SCHEMA_VERSION` export in lock-step.
- Full schema changelog: see
  [`packages/cli/README.md`](./packages/cli/README.md) "Schema
  versioning" section.

### Corpus

- 29 corpus entries across four kinds (`control_fixture`, `real`,
  `real_partial`, `derived_real`). Shape-coverage breadth gate
  enforced in CI; there are no deferred core shapes on HEAD because
  `declared_unused` is now covered by `real-semantic-search`. Control fixtures machine-assert
  expected `partiallyAnalyzedFiles`, per-permission confidence tier,
  and per-usage `derivedFrom` / `escapeForm` where declared.

### Non-goals for 0.1

- No hosted web app, no Stripe, no account system, no dashboard.
- No justification text generator.
- No telemetry. No phone-home. The CLI makes exactly one kind of
  outbound HTTP request: a codeload tarball fetch against
  `github.com` when the input is a GitHub URL.
- No Firefox / Edge / Safari support.
- Cross-function / cross-module dataflow for returned-alias escape
  detection is out of scope (same-module same-callsite only); the
  four specific limitations are documented in
  [`ROADMAP.md`](./ROADMAP.md) with pinned negative unit tests.

### Release process

See [`docs/release.md`](./docs/release.md) for the full runbook
(pre-publish checks including `NETWORK_TESTS=1 npm test`, version
bump policy, publish commands, post-publish verification, and bad-
release recovery).
