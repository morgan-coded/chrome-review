# derived-real-cookie-clearer-remote-script-src

**Kind:** `derived_real`
**Base:** `GoogleChrome/chrome-extensions-samples` @ commit
`c4393862e164d74d1b6112ced19f2a2bbe26506c`, path
`api-samples/cookies/cookie-clearer/`.
**License:** Apache-2.0 (see [`corpus/real/LICENSE`](../../real/LICENSE) —
the same upstream license that covers `corpus/real/cookie-clearer/`).

## Why this exists

No curated MV3 sample in `GoogleChrome/chrome-extensions-samples` ships
with a remote `<script src>` in popup HTML — curated samples are
deliberately clean. Yet a CDN-loaded `<script src="https://...">` in
popup / options HTML is the canonical real-world Chrome Web Store
remote-hosted-code rejection shape (developers shipping
jQuery / Bootstrap / analytics from a CDN instead of bundling locally).

Before this fixture, every corpus entry exercising any of the eight
remote-hosted-code detector kinds was a synthetic `control_fixture`.
The analyzer's behavior on real upstream HTML had no corpus proof.
This entry closes that single gap by taking the smallest possible
license-clean real popup-HTML base and adding **one** line that mirrors
the real-world rejection pattern. It is explicitly labeled
`derived_real`, **not** `real` — the trust value is "the detector
fires correctly on a real upstream HTML structure with one realistic
modification," not "an extension in the wild looked like this."

## Exact diff vs. upstream

```diff
--- corpus/real/cookie-clearer/popup.html
+++ corpus/derived-real/cookie-clearer-remote-script-src/popup.html
@@
 <!doctype html>
 <html>
   <head>
+    <script src="https://cdn.jsdelivr.net/npm/jquery@3.7.1/dist/jquery.min.js"></script>
     <script src="popup.js" type="module"></script>
   </head>
```

`manifest.json`, `popup.js`, and the rest of `popup.html` are byte-for-byte
identical to the verbatim upstream copy under
[`corpus/real/cookie-clearer/`](../../real/cookie-clearer/).

## Expected analyzer behavior

- One `html_remote_script_src` finding at `popup.html:4`, confidence
  HIGH (the URL matches `https?://...`).
- The pre-existing local `<script src="popup.js">` resolves as a
  popup-script entry point and is walked normally; `chrome.cookies.*`
  and `chrome.tabs.query` usage is detected as before.
- `cookies` permission stays `declared_and_used` HIGH; `tabs`
  permission stays `undeclared_but_used` MEDIUM (the host_permission
  `<all_urls>` plausibly covers `tab.url` access).
- `host_permissions: ["<all_urls>"]` with no `content_scripts` and no
  DNR rules continues to hit the caveat path (no
  `overbroad_host_permission` finding emitted).

## What this does NOT prove

- This is not evidence that any specific real published extension
  ships this exact popup HTML at this exact CDN URL. The analyzer's
  detector triggers on the SHAPE (`<script src="https?://...">`); the
  fixture demonstrates the detector fires correctly on a real-upstream
  HTML structure carrying that shape. Naturally-occurring real
  fixtures with permissive licenses for this shape were not located;
  see `corpus/CORPUS.md` for the search criteria carried forward.
- The `html_remote_script_src` HIGH finding maps to Chrome Web Store
  remote-hosted-code policy risk; it does not promise rejection. The
  finding's explanation in
  [`packages/parser/src/html.ts`](../../../packages/parser/src/html.ts)
  is policy-accurate ("Chrome Web Store disallows executing remotely
  hosted code in MV3") rather than predictive.
