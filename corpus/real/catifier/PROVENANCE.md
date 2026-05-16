# real-catifier

**Kind:** `real`
**Upstream:** `GoogleChrome/chrome-extensions-samples` @ commit
`c4393862e164d74d1b6112ced19f2a2bbe26506c`, path
`functional-samples/sample.catifier/`.
**License:** Apache-2.0 (see [`./LICENSE`](./LICENSE) — verbatim
upstream copy; identical content also lives at
[`corpus/real/LICENSE`](../LICENSE) since every entry under
`corpus/real/` from this upstream at the pinned SHA shares this
license).
**Date added to corpus:** initial analyzer work.

## What this fixture covers

A pure declarativeNetRequest extension with no scripts at all — the
manifest wires `declarative_net_request.rule_resources` to a single
JSON file and that's the entire extension's behavior. Demonstrates
the analyzer's handling of the "manifest-wired with no JS" shape.

Shape coverage:

- `declarative_net_request` — DNR is the only API surface.
- `broad_hosts` — declares `host_permissions: ["<all_urls>"]`. The
  DNR rule uses unanchored urlFilter, so the host-scope rule
  correctly stays silent (with a caveat) rather than emitting a
  false-positive overbreadth finding — the broad host_permissions
  is consistent with the DNR rule's broad scope.

## What is vendored

Verbatim copies from upstream:

- `manifest.json`
- `rules.json` (the DNR rule resource)
- `README.md`

Nothing is omitted; this is the entire upstream extension.

## Expected analyzer behavior

- `declarativeNetRequest` declared, no chrome.declarativeNetRequest.*
  call sites (none exist), but `rule_resources` is wired and the
  rule file parses → `declared_manifest_wired` MEDIUM with a note
  citing the rule count and action mix.
- No host-scope finding (DNR scope is broad/unanchored — caveat
  explains why we don't claim narrowness).
- No remote-code findings.
