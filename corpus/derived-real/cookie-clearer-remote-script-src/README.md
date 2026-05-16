# Cookie Clearer (derived: remote-script-src)

**Kind:** `derived_real`. See [`DERIVED.md`](./DERIVED.md) for the exact
diff against upstream.

This is `corpus/real/cookie-clearer/` with a single line added to
`popup.html`: a `<script src="https://cdn.jsdelivr.net/...">` that
mirrors the canonical Chrome Web Store remote-hosted-code rejection
pattern (CDN-loaded jQuery / Bootstrap shipped without bundling
locally). It exists to prove the analyzer's `html_remote_script_src`
detector fires correctly on a real upstream popup-HTML structure, not
just on a synthetic control fixture.

The base extension's behavior is otherwise identical to the upstream
sample documented in [`../../real/cookie-clearer/README.md`](../../real/cookie-clearer/README.md).
