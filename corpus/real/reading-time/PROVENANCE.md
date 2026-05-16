# real-reading-time

**Kind:** `real`
**Upstream:** `GoogleChrome/chrome-extensions-samples` @ commit
`c4393862e164d74d1b6112ced19f2a2bbe26506c`, path
`functional-samples/tutorial.reading-time/`.
**License:** Apache-2.0 (see [`./LICENSE`](./LICENSE) — verbatim
upstream copy; identical content also lives at
[`corpus/real/LICENSE`](../LICENSE) since every entry under
`corpus/real/` from `GoogleChrome/chrome-extensions-samples` at the
pinned SHA shares this license).
**Date added to corpus:** 2026-04-23.

## What this fixture covers

The smallest possible content-script extension: a single content script
injected into two narrow `https://developer.chrome.com/docs/...` host
patterns, no chrome.* API surface at all. Pure DOM manipulation.

This entry covers the core shapes:
- `content_script_heavy` — the entire extension is a content script.
- `narrow_hosts` — `content_scripts.matches` lists exactly two
  developer.chrome.com paths; nothing broader.

## What is vendored

Verbatim copies from upstream:

- `manifest.json`
- `scripts/content.js` (carries the upstream Apache-2.0 license header)
- `images/icon-{16,32,48,128}.png`
- `README.md`

Nothing is omitted; this is the full upstream extension.

## Relationship to derived-real-reading-time-overbroad

`corpus/derived-real/reading-time-overbroad/` is the SAME upstream
extension with one line added to its manifest
(`host_permissions: ["<all_urls>"]`) to exercise the
`overbroad_host_permission` finding. This `real-reading-time` entry is
the unmodified baseline; comparing the two analyzer outputs is a clean
illustration of what a single bad host_permissions line does to a
report.

## Expected analyzer behavior

- No declared permissions, no host_permissions.
- Two narrow content_script matches.
- No chrome.* API usage; no remote-code findings.
- No host-scope findings (declared scope is empty).
