# Real-world MV3 corpus

Each directory here is an **unpacked extension** copied verbatim (or
with a small documented derivation) from upstream. Per-entry license
artifacts live alongside each entry as `LICENSE` and provenance notes
as `PROVENANCE.md` (provenance cleanup); this top-level NOTICE is the
index.

The five Google-samples entries reproduce from
[`GoogleChrome/chrome-extensions-samples`](https://github.com/GoogleChrome/chrome-extensions-samples)
(Apache-2.0), commit `c4393862e164d74d1b6112ced19f2a2bbe26506c`. The
root-level [`LICENSE`](./LICENSE) in this directory is the Apache-2.0
text shared across those entries; each entry also carries a
per-directory `LICENSE` for self-contained vendoring. The SemanticSearch
entry is MIT-licensed. The uBOL entry is GPL-3.0 and carries its own
licenses.

## Entry index

| dir                    | upstream                                                                                                              | license    | kind           |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------- | -------------- |
| `focus-mode/`          | `functional-samples/tutorial.focus-mode/`                                                                             | Apache-2.0 | `real`         |
| `cookie-clearer/`      | `api-samples/cookies/cookie-clearer/`                                                                                 | Apache-2.0 | `real`         |
| `libraries-xhr-in-sw/` | `functional-samples/libraries-xhr-in-sw/` (built `dist/background.js` from `npm run build` at the pinned upstream SHA) | Apache-2.0 | `real`         |
| `catifier/`            | `functional-samples/sample.catifier/`                                                                                 | Apache-2.0 | `real`         |
| `reading-time/`        | `functional-samples/tutorial.reading-time/`                                                                           | Apache-2.0 | `real`         |
| `semantic-search/`     | [`atMiaobo/SemanticSearch`](https://github.com/atMiaobo/SemanticSearch) @ `5da115e3b6327905c25a6365bc99c436c9c63537` | MIT        | `real`         |
| `ubol/`                | [`uBlockOrigin/uBOL-home`](https://github.com/uBlockOrigin/uBOL-home) @ `8da62653d410e6560581eb85b49fc63d892de52f`, path `chromium/` | GPL-3.0    | `real_partial` |

See each entry's `PROVENANCE.md` for its exact vendored contents and
its `LICENSE` for the license text. uBOL has two license files: the
primary `corpus/real/ubol/LICENSE` matches `chromium/LICENSE.txt`
upstream (renamed for per-entry filename parity with sibling entries);
`corpus/real/ubol/LICENSE-repo` is the uBOL-home
repo-root `LICENSE` (same license, different revision).

## Derived-real entries

A **derived-real** corpus entry is a small, documented modification of
a real upstream sample. Used when the canonical shape the corpus needs
to test does not exist naturally in any curated sample. Each
derived-real entry has a `DERIVED.md` documenting the exact diff.

| dir                                             | base                                                                                                | derivation                                                                                                         |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `../derived-real/reading-time-overbroad/`       | `functional-samples/tutorial.reading-time/`                                                         | +1 line: `host_permissions: ["<all_urls>"]`                                                                        |
| `../derived-real/libraries-xhr-in-sw-minified/` | `functional-samples/libraries-xhr-in-sw/` (source-map remapping coverage — terser-minified `dist/background.js`) | `dist/background.js` replaced with terser output + sibling source map; everything else verbatim. See `DERIVED.md`. |

These are used by the corpus test suite to validate the analyzer
against real MV3 extensions rather than only against self-authored
control fixtures. Expectation files are in
[`tests/corpus-expected/`](../../tests/corpus-expected/).
