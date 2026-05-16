# real-ubol (real_partial)

**Kind:** `real_partial` — a subset of a real published extension.
**Upstream:** [uBlockOrigin/uBOL-home](https://github.com/uBlockOrigin/uBOL-home)
at commit `8da62653d410e6560581eb85b49fc63d892de52f`.
**License:** GPL-3.0. The canonical per-entry license file is `LICENSE`
(regression coverage renamed the file from upstream's
`LICENSE.txt` to `LICENSE` for filename parity across `corpus/real/*`;
the contents are unchanged and match upstream's
`chromium/LICENSE.txt` byte-for-byte). The uBOL-home repo-root
`LICENSE` is also vendored as `LICENSE-repo`; its contents are GPL-3.0
with a slightly different copyright-line formatting (`<https://fsf.org/>`
vs `{http://fsf.org/}`) — same license, different revision. Both are
preserved because upstream ships them separately.

## What's vendored

- `manifest.json` — **verbatim** from `chromium/manifest.json` at the pinned
  SHA. Not modified.
- `js/` — all 47 files from `chromium/js/`, **verbatim**. Non-minified.
- `web_accessible_resources/` — **verbatim** from `chromium/web_accessible_resources/`.
- `rulesets/main/ubol-tests.json` — small (~2.5K, 8 rules).
- `rulesets/main/block-lan.json` — small (~4.5K).
- `rulesets/main/urlhaus-full.json` — medium (~328K, ~3k rules). Production-scale
  DNR rule file exercising our `ruleCount`, `actionTypes`, and host-extraction
  paths on real data.

## What's NOT vendored (intentionally)

- All other ruleset files (`easylist.json` at 1.6MB, `easyprivacy.json` at 2MB,
  many language packs, etc.). The `manifest.json` still references them, so
  the analyzer will correctly report them as `file_missing` via the DNR
  summary. This is deliberate: it validates that the analyzer handles a real
  manifest with 55+ `rule_resources` entries gracefully even when most files
  are absent.
- HTML pages referenced by the manifest (`popup.html`, `dashboard.html`,
  `managed_storage.json`, etc.) and images. The analyzer will report these
  as `file_missing` too.

## Why this is "real_partial" rather than "real"

A faithful full copy of upstream `chromium/` is 34MB — too large to vendor
for a test corpus. The vendored subset preserves the manifest verbatim so
the analyzer's interpretation of rule_resources, permissions, and
host_permissions matches reality exactly. Evidence of missing optional
rulesets and HTML entry points is a feature of this entry, not a bug.

## What this entry calibrates

- Real MV3 manifest with 55+ `rule_resources` entries (vs. `catifier` with 1).
- Real production-scale JS (~730KB across 47 files, all non-minified).
- Real production DNR rule file (`urlhaus-full.json`, ~3k rules with mixed
  action types and anchored urlFilters).
- Graceful degradation when some rule_resources files are absent.
- `host_permissions: ["<all_urls>"]` with `activeTab` + `scripting` +
  `declarativeNetRequest` all declared — exactly the "multi-justified broad
  scope" case the host-scope rule down-weights.
