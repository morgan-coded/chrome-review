# SemanticSearch corpus entry

- Upstream: https://github.com/atMiaobo/SemanticSearch
- Pinned commit: `5da115e3b6327905c25a6365bc99c436c9c63537`
- License: MIT (`LICENSE` copied from upstream)
- Corpus kind: `real`

## Vendored contents

This directory is a verbatim copy of the repository files at the pinned commit,
excluding only the upstream `.git/` directory. No extension source files were
modified.

## What this proves

- A real MV3 extension can declare `activeTab` and `scripting` while the static
  analyzer finds no direct evidence for either permission.
- That absence is only LOW-confidence static evidence, not proof the
  permissions are unused.
- Broad `<all_urls>` host scope is not always overbroad: this extension also
  declares a `<all_urls>` content script, so the host-scope rule should not emit
  an overbroad finding.
- `wasm-unsafe-eval` in MV3 CSP is not the same token as `unsafe-eval` and
  should not trigger the unsafe-eval caveat.

## What this does not prove

- It does not prove the extension would pass Chrome Web Store review.
- It does not prove `activeTab` or `scripting` are truly unused at runtime.
- It does not exercise a remote-hosted-code positive case.
- It does not exercise minified or bundled production output.
