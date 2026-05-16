# chrome-review — Build Spec

## What this project is

`chrome-review` is a **pre-submission auditor for Chrome Web Store extensions**.
Its purpose is to catch the rejection patterns that cost developers 1–3 business days per resubmission, with an initial focus on:

1. permission-to-usage diff
2. remote-hosted-code detection
3. legible CLI output
4. corpus-backed static analysis
   This is **not** the full startup build. This is the **initial analyzer**.

---

## Source-of-truth constraints

Follow these constraints exactly:

- Static analysis only
- Do **not** execute extension code
- No telemetry
- No phone-home behavior
- Optimize for source-available repos first
- Be honest about partial coverage on minified/bundled output
- False certainty is worse than partial coverage
- Every finding must include a confidence tier

---

## What to build now

Build only these things:

### 1. Repo scaffold

Use this structure:

```text
chrome-review/
  README.md
  ROADMAP.md
  BUILD.md
  corpus/
  packages/
    parser/
    rules/
    cli/
  tests/
    corpus-expected/
    unit/
```

Use a minimal Node + TypeScript monorepo/workspace setup.

⸻

### 2. Corpus first

Before writing analyzer logic, build a truth set of Manifest V3 Chrome extensions covering the shapes below. The original spec called for "10 real GitHub MV3 extensions"; the working design is now a **mixed corpus** of `control_fixture` (synthetic, single-shape), `real` (verbatim upstream), `real_partial` (subset of upstream, manifest verbatim), and `derived_real` (small, documented modification of an upstream sample). What matters is **shape coverage**, not a raw count of "10 real" — clean real data is genuinely hard to obtain for some shapes (e.g. `declared_unused` is a detection capability, not an extension category). The corpus test enforces shape coverage as the kill criterion (`tests/corpus/corpus.test.mjs`).

Cover these shapes:

1. simple popup-only extension
2. content-script-heavy extension
3. background service worker extension
4. framework-bundled extension
5. extension with broad host_permissions like `<all_urls>`
6. extension with narrow host_permissions
7. extension using `chrome.storage.*` heavily
8. extension using `declarativeNetRequest`
9. extension using `chrome.scripting.executeScript`
10. extension with a declared but apparently unused permission, or a clearly labeled local control case

These shapes are the canonical token vocabulary for the `shapes` field on each catalog entry. The breadth-forcing scorecard (in `tests/corpus/corpus.test.mjs`) requires that every shape be covered by at least one entry of kind `real` or `real_partial`. `control_fixture` and `derived_real` entries do NOT count toward that gate — they keep the analyzer honest on a single-axis fixture, but they cannot stand in for real-world variation.

For each corpus item, create a manually reasoned expected-output file under:

```
tests/corpus-expected/
```

Each expectation file should include:

- repo name / source
- declared permissions
- declared host permissions
- permissions actually used
- evidence file/line where possible
- declared but apparently unused permissions
- remote-hosted-code patterns if any
- ambiguities / unresolved cases

The corpus is the truth set. Do not skip this.

⸻

### 3. Parser package

Build `packages/parser` first.

It must:

- parse `manifest.json`
- extract:
  - permissions
  - host_permissions
  - content_scripts
  - background / service worker
  - web_accessible_resources
  - action/popup entry points when relevant
- resolve entry points reachable from the manifest
- walk static imports
- walk dynamic `import()` when the specifier is a string literal
- detect `chrome.*` and `browser.*` API usage via AST walk
- detect manifest-wired behavior such as content scripts declared in the manifest
- detect programmatic injection patterns such as `chrome.scripting.executeScript`
- record unresolved imports / parse failures / uncertainties explicitly

If the parser cannot resolve something, it must surface that uncertainty.

Do not silently guess.

⸻

### 4. Permission-to-usage diff engine

Build this next. This is the core product.

For each permission, determine:

- declared and explicitly used
- declared but no evidence found
- likely required but undeclared
- implicitly involved via manifest wiring
- host permission likely broader than observed behavior, where detectable

Initial permission families to support:

- tabs
- storage
- scripting
- runtime
- activeTab
- declarativeNetRequest
- alarms
- notifications
- contextMenus
- bookmarks
- history
- webNavigation
- identity
- cookies
- downloads

Do not pretend full coverage. If a permission family is partial, state that clearly.

⸻

### 5. Confidence model

Every finding must carry one of these levels:

- **HIGH** — explicit API usage with file/line evidence
- **MEDIUM** — inferred from manifest wiring or indirect but credible evidence
- **LOW** — declared but no clear evidence found, or ambiguous because parsing was incomplete

This must be part of the engine design now, not added later.

⸻

### 6. CLI

Build `packages/cli` after the core engine is useful.

Target commands:

```
npx chrome-review ./path-to-extension
npx chrome-review /local/dir
```

GitHub repo URL support is optional for this release. Do not let it derail the core analyzer.

CLI output must be legible.

For each permission, show:

- permission name
- where declared
- status
- confidence
- evidence file/line
- note when evidence is missing or parsing was incomplete

Example shape:

```
Permission: "tabs"
Declared in: manifest.json:12
Status: HIGH CONFIDENCE — used
Evidence:
- background.js:42 chrome.tabs.query(...)
- background.js:87 chrome.tabs.update(...)
Permission: "bookmarks"
Declared in: manifest.json:14
Status: LOW CONFIDENCE — no evidence found
Note:
This permission is declared but no chrome.bookmarks.* usage was detected.
Either it is unused, or the usage occurs in code the analyzer could not parse.
```

The free CLI is a real product surface, not a fake demo.

⸻

### 7. Remote-hosted-code detection

Build this after the permission diff works.

Implement rules-based checks for:

1. external `<script src="http..."> ` or `https://...` patterns in HTML
2. `eval()` on remotely-derived or fetched strings when traceable
3. `Function(...)` constructor on remotely-derived strings
4. dynamic `import()` of remote URLs or unresolved non-literal imports
5. `fetch()` response flowing into `eval`, `Function`, or worker/blob execution paths
6. suspicious remote worker creation patterns

Each detection must be an instance with:

- file
- line if available
- confidence
- short explanation

No overclaiming.

⸻

### 8. Tests

Build both:

- unit tests for parser utilities and rule functions
- corpus tests against `tests/corpus-expected/`

Add a clear command to run tests.

Main threshold:

Run the analyzer against every corpus item. The breadth gate fails if any core shape lacks a `real`/`real_partial` entry that scores PASS or USEFUL. Raw floors stay in place as a safety net (PASS|USEFUL count must not regress; real+real_partial entries must be ≥ 5), but **shape coverage is the primary gate**. If the gate fails, stop feature work and either close the missing shape with a real entry or improve the engine until an existing real entry crosses the bar.

⸻

## What not to build now

Do not build any of the following in this version:

- hosted web app
- accounts
- Stripe checkout
- payment flows
- email delivery system
- PDFs
- dashboard
- subscriptions
- continuous monitoring
- marketing site
- analytics
- browser extension support
- Firefox / Edge / Safari support
- automated copy-polish features
- “v2” ideas

Also defer:

- permission-justification text generation
- hosted audit flow
- zip upload UI
- account infrastructure
- ongoing rule-update system

If tempted to build any of these, stop and improve analyzer correctness instead.

⸻

## Implementation order

Follow this order exactly:

**Step 1 — scaffold repo**

Create the monorepo/workspace and package boundaries.

**Step 2 — corpus**

Collect the 10 extension repos and write manual expected outputs.

**Step 3 — parser**

Implement manifest parsing, entry-point discovery, import walking, and API-usage detection.

**Step 4 — permission diff**

Implement declared-vs-used-vs-undeclared logic with confidence tiers.

**Step 5 — CLI**

Print useful local output.

**Step 6 — remote-hosted-code rules**

Add rules-based findings.

**Step 7 — tests**

Validate against corpus and unit tests.

⸻

## Technical design guidance

Keep package responsibilities clean:

**packages/parser**

Owns:

- manifest parsing
- entry-point resolution
- AST parsing / walking
- symbol/API usage extraction
- uncertainty tracking

**packages/rules**

Owns:

- permission diff logic
- host permission scope heuristics
- remote-hosted-code rules
- finding generation
- confidence assignment helpers

**packages/cli**

Owns:

- local path input
- invoking parser + rules
- formatting stdout
- exit codes

**tests/**

Owns:

- corpus expectations
- unit tests
- regression tests

⸻

## Suggested types

Create types/interfaces for at least:

- `ManifestAnalysis`
- `EntryPoint`
- `ApiUsage`
- `PermissionFinding`
- `RemoteCodeFinding`
- `ConfidenceLevel`
- `RuleResult`
- `CorpusExpectation`

Keep types explicit and modular.

⸻

## Output honesty rules

These are non-negotiable:

1. Never present ambiguous findings as certain
2. Always surface unresolved imports / parse failures
3. Prefer “LOW confidence, here’s why” over silence
4. Optimize for trust, not impressive-looking output
5. Make bundled/minified limitations visible in results

⸻

## Deliverables

At the end, provide:

1. final repo tree
2. files created/changed
3. corpus items selected
4. what the parser supports
5. what the rules engine supports
6. what the CLI supports
7. what is partial / weak / deferred
8. exact commands to run the CLI and tests

⸻

## Stop condition

Do not expand scope until both of these are true:

1. **Shape coverage** — every core shape (the 10 listed in §2) has at least one `real` or `real_partial` corpus entry that scores PASS or USEFUL.
2. **No regressions** — total PASS|USEFUL entry count does not drop, and real+real_partial entry count stays ≥ 5.

If either is not true, stop building features and improve the engine.

⸻

## Final instruction

Do not build the startup.

Build the analyzer foundation that can earn the right to become a product.
