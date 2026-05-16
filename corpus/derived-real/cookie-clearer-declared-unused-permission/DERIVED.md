# derived-real-cookie-clearer-declared-unused-permission

**Kind:** `derived_real`
**Base:** `GoogleChrome/chrome-extensions-samples` @ commit
`c4393862e164d74d1b6112ced19f2a2bbe26506c`, path
`api-samples/cookies/cookie-clearer/`.
**License:** Apache-2.0 (carried via the entry's own
[`LICENSE`](./LICENSE) file).
**Date added to corpus:** 2026-04-26 trust-proof pass.

## Why this exists

The synthetic `control-declared-unused` fixture already proves the
mechanics of `declared_no_evidence`, and the real
`libraries-xhr-in-sw` sample incidentally declares `activeTab` without
observable `chrome.scripting.*` or `chrome.tabs.*` use. Neither is an
intentional, real-shape popup fixture for the report wording developers
would see when a normal permission has no static evidence.

No license-clean natural MV3 candidate was found during the targeted
search. This fixture therefore derives from the small,
Apache-2.0 Cookie Clearer sample and adds exactly one declared
permission that the analyzer should not find evidence for.

## Exact diff vs. upstream

```diff
--- upstream/api-samples/cookies/cookie-clearer/manifest.json
+++ corpus/derived-real/cookie-clearer-declared-unused-permission/manifest.json
@@
-  "permissions": ["cookies"],
+  "permissions": ["cookies", "bookmarks"],
```

`popup.html`, `popup.js`, `README.md`, and `LICENSE` are verbatim copies
from upstream.

## What this proves

- The analyzer emits `cookies` as `declared_and_used` with HIGH
  confidence from real popup code.
- The analyzer emits `bookmarks` as `declared_no_evidence` with LOW
  confidence when no `chrome.bookmarks.*` evidence exists in the
  reachable static graph.
- The CLI wording must preserve uncertainty: this is static absence of
  evidence, not proof that the permission is unused in every possible
  runtime path.

## What this does NOT prove

- It is not a naturally occurring real extension with a dead
  `bookmarks` permission.
- It does not close the catalog's deferred `declared_unused` breadth
  gate, because derived-real entries intentionally do not count as real
  shape coverage.
- It does not prove the analyzer can find every hidden or dynamically
  assembled permission use.
