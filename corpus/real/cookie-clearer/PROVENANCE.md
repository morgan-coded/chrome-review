# real-cookie-clearer

**Kind:** `real`
**Upstream:** `GoogleChrome/chrome-extensions-samples` @ commit
`c4393862e164d74d1b6112ced19f2a2bbe26506c`, path
`api-samples/cookies/cookie-clearer/`.
**License:** Apache-2.0 (see [`./LICENSE`](./LICENSE) — verbatim
upstream copy; identical content also lives at
[`corpus/real/LICENSE`](../LICENSE) since every entry under
`corpus/real/` from this upstream at the pinned SHA shares this
license).
**Date added to corpus:** initial analyzer work.

## What this fixture covers

A real popup-only extension that uses `chrome.cookies.*` to delete
cookies for a user-supplied domain, plus a single `chrome.tabs.query`
call to seed the input with the active tab's hostname.

Shape coverage:

- `popup_only` — `action.default_popup` is the only entry surface;
  no service worker, no content scripts.
- `broad_hosts` — declares `host_permissions: ["<all_urls>"]` (the
  cookies API needs a matching host_permission to operate on
  arbitrary cookies).

This entry is also the canonical anchor for the nuanced
"undeclared but used: tabs (MEDIUM)" finding: the popup calls
`chrome.tabs.query()` without declaring the `tabs` permission. That
works at runtime if `tab.url` access is covered by a host_permission
(here, `<all_urls>` covers it), so the analyzer reports
`undeclared_but_used` MEDIUM with a specific note rather than a
HIGH "Chrome will reject" message.

## What is vendored

Verbatim copies from upstream:

- `manifest.json`
- `popup.html`
- `popup.js`
- `README.md`

Nothing is omitted.
