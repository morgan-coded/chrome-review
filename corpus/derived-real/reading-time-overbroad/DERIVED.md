# derived-real-reading-time-overbroad

**Kind:** `derived_real`
**Base:** `GoogleChrome/chrome-extensions-samples` @ commit
`c4393862e164d74d1b6112ced19f2a2bbe26506c`, path
`functional-samples/tutorial.reading-time/`.
**License:** Apache-2.0 (see `corpus/real/LICENSE`).

## Why this exists

No curated MV3 sample ships with the canonical overbreadth pattern
(`host_permissions: ["<all_urls>"]` combined with narrow
`content_scripts.matches`) — curated samples are deliberately clean. To
validate the analyzer's `overbroad_host_permission` rule against
real-shape MV3 code rather than a synthetic control fixture, we fork
`tutorial.reading-time` and add exactly **one** line to its manifest.

## Exact diff vs. upstream

```diff
--- upstream/functional-samples/tutorial.reading-time/manifest.json
+++ corpus/derived-real/reading-time-overbroad/manifest.json
@@
     "48": "images/icon-48.png",
     "128": "images/icon-128.png"
   },
+  "host_permissions": ["<all_urls>"],
   "content_scripts": [
```

Nothing else is modified. `scripts/content.js`, `images/*`, and
`README.md` are verbatim copies from upstream.

## Expected analyzer behavior

- `content_scripts.matches` are narrow: the two `developer.chrome.com`
  paths.
- `host_permissions` is broad: `<all_urls>`.
- The extension does not declare `activeTab` + `scripting` and has no
  DNR rules, so no down-weighting signal applies.
- Expected finding: `overbroad_host_permission` at `MEDIUM`.
