# real-focus-mode

**Kind:** `real`
**Upstream:** `GoogleChrome/chrome-extensions-samples` @ commit
`c4393862e164d74d1b6112ced19f2a2bbe26506c`, path
`functional-samples/tutorial.focus-mode/`.
**License:** Apache-2.0 (see [`./LICENSE`](./LICENSE) — verbatim
upstream copy; identical content also lives at
[`corpus/real/LICENSE`](../LICENSE) since every entry under
`corpus/real/` from this upstream at the pinned SHA shares this
license).
**Date added to corpus:** initial analyzer work.

## What this fixture covers

A small action-popup-driven extension that toggles a "focus mode"
stylesheet on the active tab via `chrome.scripting.insertCSS` /
`removeCSS`. Real MV3 service-worker entry point. Backbone of the
shape coverage:

- `scripting_execute` — uses `chrome.scripting.*`.
- `service_worker_heavy` — single background service worker, no
  popup script.

## What is vendored

Verbatim copies from upstream:

- `manifest.json`
- `background.js`
- `focus-mode.css`
- `images/icon-{16,32,48,128}.png`
- `README.md`

Nothing is omitted; this is the full upstream extension.

## Expected analyzer behavior

- `scripting` declared and used → `declared_and_used` HIGH.
- `activeTab` declared, no chrome.scripting.* / chrome.tabs.* usage
  in scope → `declared_manifest_wired` MEDIUM (the activeTab +
  scripting combination is the legitimate justification — see the
  permission-diff special-case for activeTab).
- No undeclared permissions, no remote-code findings, no host-scope
  findings.
