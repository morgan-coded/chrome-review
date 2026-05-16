# Corpus

The corpus is the truth set. The analyzer is validated by running against each
corpus item and comparing the result to the hand-authored expectation file in
[`tests/corpus-expected/`](../tests/corpus-expected/).

Four kinds of corpus entries live here. The `kind` field on each
[`CorpusExpectation`](../tests/corpus-expected/) drives the scorecard's
real-vs-control split and the strictness of confidence-tier checks.

1. **`control_fixture`** — small, synthetic extensions we author ourselves.
   Each isolates a single shape (popup-only, content-script-heavy, bundled
   output, fetch-into-eval, etc.). Kept intentionally small.

2. **`real`** — unpacked MV3 extensions copied verbatim from upstream
   (Apache-2.0 licensed Google samples in the first pass). Each goes under
   `corpus/real/<id>/` and is referenced in [`catalog.json`](./catalog.json).

3. **`real_partial`** — a subset of a real upstream extension. The manifest
   is verbatim, but some referenced files (rule resources, HTML pages, etc.)
   are intentionally not vendored to keep the corpus small. Each carries a
   `PROVENANCE.md` documenting exactly what was vendored and what was
   omitted. The analyzer's behavior on the missing files is itself part of
   the validation surface.

4. **`derived_real`** — a small, documented modification of an upstream
   sample. Used when a canonical shape (e.g. `<all_urls>` + narrow
   `content_scripts.matches`) does not occur naturally in any curated
   sample. Each entry has a `DERIVED.md` showing the exact diff.

License + provenance for `real` and `real_partial` entries live in
[`corpus/real/NOTICE.md`](./real/NOTICE.md). The CLI only ever reads from
disk, so there is no network access in tests.

## Catalog

See [`catalog.json`](./catalog.json) for the machine-readable list.

## Expectation file format

Every corpus entry has a matching expectation file at
`tests/corpus-expected/<id>.json` conforming to the `CorpusExpectation` type
exported from `@chrome-review/types`. Fields:

- `id`                         — unique id, matches the directory name.
- `kind`                       — `control_fixture` | `real` | `real_partial` | `derived_real`. Drives the scorecard.
- `source`                     — URL (with upstream commit SHA for non-control kinds) or `"control fixture, authored here"`.
- `shape`                      — short description of the extension shape.
- `path`                       — path to the extension root, relative to repo root.
- `declaredPermissions`        — what the manifest declares.
- `declaredHostPermissions`    — what the manifest declares.
- `expectedUsedPermissions`    — what a careful human reading the code expects to see used.
- `expectedUnusedPermissions`  — declared but we don't expect usage in this item.
- `expectedUndeclaredButUsed`  — usage we expect but no declaration. Each entry is either a string (existence check) or `{ permission, confidence }` (also asserts the tier).
- `expectedRemoteCodeKinds`    — remote-hosted-code shapes we expect to find.
- `expectedHostScopeFindings`  — host-scope findings we expect. Each entry is either a kind string or `{ kind, confidence }`.
- `knownAmbiguities`           — things a reasonable analyzer may get wrong; these are tolerated.
- `notes`                      — free-form notes on intent.

## How the corpus test is scored

The corpus test runner compares analyzer output to each expectation and scores
it PASS / USEFUL / UNHELPFUL. The summary line reports a real-vs-control split
so growth in the synthetic corpus does not paper over weakness on real code.

The kill criterion is **breadth-forcing**, not a flat count of "good" entries.
The gate (enforced by `tests/corpus/corpus.test.mjs`) has two layers:

1. **Shape coverage (primary gate)** — every core shape in the canonical
   token vocabulary (`popup_only`, `content_script_heavy`,
   `service_worker_heavy`, `framework_bundled`, `broad_hosts`,
   `narrow_hosts`, `storage_heavy`, `declarative_net_request`,
   `scripting_execute`, `declared_unused`) must be covered by at least
   one `real` or `real_partial` entry that scored PASS|USEFUL.
   `control_fixture` and `derived_real` entries do NOT count toward this
   gate. If a shape is missing, the scorecard prints `[MISSING]` next to
   the shape name and the gate fails.
2. **Raw floors (ratchet safety net)** — total PASS|USEFUL count does not
   drop, and `real` + `real_partial` PASS|USEFUL count stays at or above
   its current floor.

On non-control entries (`real`, `real_partial`, `derived_real`),
confidence-tier mismatches on a declared finding are graded UNHELPFUL —
synthetic-only tier slips can hide as USEFUL on controls but not on
real-world entries.

### Deferred shapes

When a core shape cannot be satisfied by a naturally-occurring real
upstream extension, the shape can be enumerated in
`corpus/catalog.json` under `deferred_shapes`. Each deferral requires a
substantive `reason` and a specific `plan`; both fields are enforced by
hard asserts in the scorecard test. Deferred shapes are excluded from
the blocking set of the primary gate but printed prominently in the
scorecard so they cannot rot silently. On HEAD, there are no deferred
core shapes: `real-semantic-search` provides the first real
`declared_unused` coverage, with LOW-confidence wording that treats
declared-no-evidence as static absence of evidence rather than proof of
runtime non-use.

## Repos evaluated and rejected (2026-04-26)

Targeted searches were run for MV3 remote-hosted-code shapes and broad
host-permission calibration. No license-clean natural MV3 fixture was found
that should be vendored for this release.

Search terms included:

- `manifest_version: 3` with `cdn.jsdelivr.net`, `cdnjs.cloudflare.com`,
  `unpkg.com`, remote `<script src>`, remote `importScripts`, and
  `new Function` / fetch-to-eval shapes.
- `manifest_version: 3` with `host_permissions`, `<all_urls>`, and license
  indicators.
- Declared-unused probes around `bookmarks`, `chrome.tabs`, and MV3 manifests.

Accepted derived proofs:

- `derived-real-cookie-clearer-remote-script-src` — Apache-2.0 Cookie Clearer
  with one remote `<script src="https://cdn.jsdelivr.net/...">` line added.
  This proves `html_remote_script_src` report evidence on a real popup HTML
  shape, not a naturally occurring remote-code extension.
- `derived-real-cookie-clearer-declared-unused-permission` — Apache-2.0 Cookie
  Clearer with one `bookmarks` permission added. This proves LOW-confidence
  `declared_no_evidence` wording on a real popup shape, not true non-use in
  a real published extension.

Rejected / not vendored candidates:

- `build-with-groq/groq-clipchat-template` — MIT and MV3, but the broad
  `<all_urls>` host scope matches its `<all_urls>` content script and the
  generated files referenced by the manifest are not present in `public/`.
  Useful as a broad-host negative, not as an overbreadth proof.
- `Maluen/Backbone-Debugger` — MPL-2.0 and MV3, but it uses `<all_urls>` in
  `content_scripts.matches` without `host_permissions`; it does not exercise
  host-permission overbreadth.
- `karl-rousseau/HybridTvViewer` — MIT, but the inspected manifest is MV2, not
  MV3.
- `venyutzky/qa-locator-inspector` — MIT and MV3, but it declares no
  `host_permissions`; it does not exercise the host-scope rule.
- `T-192004/trackonomy-website-time-tracker` — MV3 with
  `host_permissions: ["<all_urls>"]` and no content scripts, but no license was
  found, so it was not vendored.
- TensorFlow.js issue snippets and Chrome-extension gists were treated as
  research notes only; issue snippets are not clean corpus provenance.

## Corpus sourcing notes (2026-04-26)

The locally packed CLI was installed into a fresh temp project
and run against targeted public GitHub MV3 repositories without executing
extension code or running build scripts. The useful corpus result was:

- `atMiaobo/SemanticSearch` — MIT, MV3, root manifest, small committed source.
  Accepted as `real-semantic-search` because it provides a natural
  declared-no-evidence permission case (`activeTab` and `scripting`) while
  keeping the expectation conservative. It also calibrated two false-positive
  risks: broad `<all_urls>` should not be noisy when content scripts also match
  `<all_urls>`, and CSP `wasm-unsafe-eval` should not be treated as plain
  `unsafe-eval`.

Other repositories evaluated during this internal evaluation were retained as anecdotes only:

- `johnmichel/Library-Detector-for-Chrome` — MIT, useful broad-all-sites
  content-script negative; no corpus addition because existing real coverage
  already exercises the no-overbroad-host path.
- `theahura/shoot-the-messenger` — explicit but non-standard license; useful
  bundled/minified anecdote, not clean corpus provenance.
- `pedrobealves/rebindblock-extension-js` — GPL-3.0; useful broad-host caveat
  path with no content scripts, but lower value than the MIT declared-unused
  proof.
- `atMiaobo/SemanticSearch` was the only accepted corpus candidate in this
  evaluation. Unlicensed repositories (`TrackRak-Chrome-Extension`,
  `Spidey_sense`, `Truth-Lens`, `Print-All-Tabs-Automatically-Chrome`,
  `viadevtool`, `Spam_Filter-using-Aho-Corasick-`) were not vendored.
