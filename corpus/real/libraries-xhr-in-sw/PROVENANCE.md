# real-libraries-xhr-in-sw

**Kind:** `real`
**Upstream:** `GoogleChrome/chrome-extensions-samples` @ commit
`c4393862e164d74d1b6112ced19f2a2bbe26506c`, path
`functional-samples/libraries-xhr-in-sw/`.
**License:** Apache-2.0 (see [`./LICENSE`](./LICENSE) — verbatim
upstream copy; identical content also lives at
[`corpus/real/LICENSE`](../LICENSE) since every entry under
`corpus/real/` from this upstream at the pinned SHA shares this
license).
**Date added to corpus:** initial analyzer work.

## What this fixture covers

A real Rollup-bundled MV3 extension that uses an XHR shim inside a
service worker plus `chrome.sidePanel.*` for its primary surface.
Demonstrates the analyzer's behavior on a non-minified rolled-up
bundle.

Shape coverage:

- `service_worker_heavy` — bundle ships as `dist/background.js`
  (Rollup output, ~218 lines, NOT minified — see
  `corpus/derived-real/libraries-xhr-in-sw-minified/` for the
  minified variant that exercises source-map remapping).
- `framework_bundled` — Rollup-built dist artifact.
- `broad_hosts` — `host_permissions: ["<all_urls>"]`.

## What is vendored

Verbatim copies from upstream:

- `manifest.json`
- `background.js` (the unbundled rollup input)
- `dist/background.js` (the rolled-up bundle, what the manifest's
  service_worker actually loads)
- `package.json`, `rollup.config.mjs`
- `sidepanel/` (HTML + JS for the side panel surface)
- `third_party/` (xhr-shim, with its own LICENSE preserved)
- `README.md`

Nothing is omitted.

## Expected analyzer behavior

- `sidePanel` (declared, used via chrome.sidePanel.* in the bundle)
  → `declared_and_used` MEDIUM (the auto-name-match path: the
  permission name and namespace match by convention; we don't have a
  curated mapping so the tier is MEDIUM, not HIGH).
- `activeTab` declared but no chrome.scripting.* / chrome.tabs.*
  usage in scope → `declared_no_evidence` LOW. The extension uses
  chrome.action.onClicked + chrome.sidePanel.open instead.
- Broad host_permissions (`<all_urls>`) with no content_scripts →
  caveat path; no host-scope finding.
