# Confidence Tiering

Chrome Review uses three tiers so reports stay useful without pretending static analysis is perfect.

## Tiers

- **HIGH** — direct, unambiguous evidence. The analyzer saw the API call, remote URL, or static dataflow.
- **MEDIUM** — credible but indirect evidence, or a finding degraded because it crossed a static-analysis boundary.
- **LOW** — informational, partial coverage, declared-without-evidence, or an explicit caveat.

## Permission Findings

| Status | Meaning |
| --- | --- |
| `declared_and_used` | A matching API or manifest-wired capability was detected. |
| `declared_no_evidence` | Permission is declared but no matching usage was found. |
| `declared_manifest_wired` | The manifest consumes the capability declaratively. |
| `undeclared_but_used` | API usage was detected without the matching declaration. |
| `declared_unknown_family` | Permission is outside the curated analyzer set. |

Direct member chains, local aliases, and destructured Chrome API bindings are HIGH. Cross-module re-exports and escape-scope bindings are MEDIUM. Declared permissions with no evidence are LOW.

## Remote Code Findings

HIGH requires a static source-to-sink path, such as fetched code flowing into `eval`, `Function`, or Worker/Blob execution. Syntactic execution sinks without a proven network source are MEDIUM. Partial or unresolved patterns are LOW.

## Host Permission Findings

Host-permission overbreadth compares declared host permissions against observed scope from:

- content script match patterns
- declarativeNetRequest rule resources
- static network URL literals
- locally analyzable `chrome.scripting.executeScript` call sites

Broad declarations with little observed scope are MEDIUM unless there is enough evidence to downgrade the concern. Fully dynamic URLs create LOW caveats instead of silent drops.

## Partial Analysis

Bundled and minified code is handled conservatively. If a valid source map resolves, findings can recover normal confidence. If the source map is missing or invalid, findings from that file are capped and the report names the partial-analysis reason.

The goal is simple: a report should tell users what the analyzer saw, what it inferred, and where it had to stop.
