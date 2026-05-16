# chrome-review — Roadmap

This file keeps the public scope contract short. `BUILD.md` is the long-form analyzer spec.

## Current Analyzer Surface

The current build is a local/static analyzer for Manifest V3 Chrome extensions.

Implemented:

- Manifest parser for permissions, host permissions, content scripts, background service workers, popup/options/side-panel HTML, and web-accessible resources where trivially reachable.
- Entry-point walking for ESM static imports, string-literal dynamic imports, and CommonJS `require()` calls.
- AST-based `chrome.*` / `browser.*` API usage detection, including direct member chains, aliases, destructuring, cross-module re-exports, and several escape-scope cases.
- Permission-to-usage diff with `HIGH`, `MEDIUM`, and `LOW` confidence tiers.
- Host-permission scope analysis informed by content-script matches, declarativeNetRequest resources, and network URL literals.
- Remote-hosted-code detectors for static HTML and JavaScript patterns such as remote scripts, remote imports, fetch-to-eval shapes, Worker/Blob flows, string timers, `document.write`, and `importScripts`.
- Source-map-aware handling for minified bundles, with explicit partial-analysis notes when the analyzer cannot prove enough.
- CLI support for local extension directories and public GitHub repo URLs.
- JSON output validated against the report schema.
- Corpus and unit tests covering control fixtures, real/partial upstream fixtures, and known non-detections.

## Supported Permission Families

Primary families: `tabs`, `storage`, `scripting`, `runtime`, `activeTab`, `declarativeNetRequest`, `alarms`, `notifications`, `contextMenus`, `bookmarks`, `history`, `webNavigation`, `identity`, `cookies`, and `downloads`.

Additional families: `webRequest`, `offscreen`, `unlimitedStorage`, `clipboardRead`, `clipboardWrite`, `management`, `topSites`, `tts`, `tabGroups`, and `debugger`.

Unknown declared permissions are still reported as declared, but they are marked as partial coverage instead of silently ignored.

## Explicitly Out Of Scope

- Hosted web app or upload dashboard.
- Accounts, Stripe, subscriptions, email delivery, PDFs, or continuous monitoring.
- Firefox, Edge, or Safari extension analysis.
- Permission-justification text generation.
- Automated copy-polish features.
- Telemetry or phone-home behavior.
- Runtime execution of extension code.

## Known Partial Areas

- Bundled/minified code is analyzed conservatively. If a source map is missing or invalid, findings from that file are capped and the report explains the uncertainty.
- Dynamic `import()` with non-literal specifiers is recorded as unresolved.
- `eval` / `Function` dataflow is syntactic, not a full taint-analysis engine.
- Non-JS/TS content script resources such as WASM are out of scope.
- GitHub URL ingestion intentionally stays simple: no request retry, no tarball size cap, and no codeload timeout yet.

## Next Useful Work

1. Add a `.chrome-review.json` suppression file for known/accepted findings.
2. Harden GitHub URL ingestion with timeout, retry, and size-cap behavior.
3. Add more real-world corpus fixtures for bundled extensions and side-panel-heavy extensions.
4. Improve user-facing messages for partially analyzed bundles.
