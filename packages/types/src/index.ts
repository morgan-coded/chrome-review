/**
 * Shared types for chrome-review. Kept deliberately modular and explicit.
 * If a new finding kind is added, it goes here first.
 */

export type ConfidenceLevel = 'HIGH' | 'MEDIUM' | 'LOW';

/** Where something was observed in source. */
export interface SourceLocation {
  /** Path relative to the extension root. */
  file: string;
  /** 1-based line, if known. */
  line?: number;
  /** 1-based column, if known. */
  column?: number;
}

/**
 * How a chrome.* / browser.* usage was detected. Drives confidence-tier
 * propagation in the rules engine: 'direct' / 'local_alias' / 'destructure'
 * are HIGH-quality evidence; 'cross_module' / 'escape_scope' are MEDIUM
 * because the binding crossed a module boundary or escaped a simple
 * scope-local pattern (we can't statically prove the binding still points
 * at chrome / browser).
 */
export type ApiUsageDerivation =
  | 'direct'
  | 'local_alias'
  | 'destructure'
  | 'cross_module'
  | 'escape_scope';

/**
 * When `derivedFrom === 'escape_scope'`, which specific escape form was
 * detected at the binding site. This lets the permission-diff rationale
 * tell the user WHICH form triggered the
 * MEDIUM-tier downgrade. Every value maps to the same tier
 * (MEDIUM via escape_scope); this field is narrative only.
 *
 * Forms:
 *   - 'return_escape'         — binding assigned from the return value of a
 *                               function that returns a chrome-rooted
 *                               binding (regression coverage).
 *   - 'top_level_let'         — `let x = chrome` / `let x = chrome.tabs` at
 *                               program scope.
 *   - 'top_level_var'         — `var x = chrome` at program scope.
 *   - 'function_scope'        — `const x = chrome` inside a function body.
 *   - 'block_scope'           — `const x = chrome` inside a non-function
 *                               block (if/while/for body, etc.).
 *   - 'rebinding'             — identifier was ever LHS of a later `=`
 *                               assignment (mutable binding signal).
 *   - 'object_property_store' — `obj.prop = chrome[.chain]`.
 *   - 'assignment_binding'    — `let x; x = chrome;` (declaration without
 *                               init, chrome RHS on a later assignment).
 */
export type ApiUsageEscapeForm =
  | 'return_escape'
  | 'top_level_let'
  | 'top_level_var'
  | 'function_scope'
  | 'block_scope'
  | 'rebinding'
  | 'object_property_store'
  | 'assignment_binding';

/** A single occurrence of a chrome.* / browser.* API reference. */
export interface ApiUsage {
  /** e.g. "chrome.tabs.query" */
  api: string;
  /** Top-level namespace, e.g. "tabs", "storage", "scripting". */
  namespace: string;
  loc: SourceLocation;
  /** Original source snippet for the usage, truncated. */
  snippet?: string;
  /**
   * How this usage was detected. Optional for backward compatibility;
   * absent values are treated as 'direct' by the rules engine.
   */
  derivedFrom?: ApiUsageDerivation;
  /**
   * Which specific escape form was detected at the binding site, when
   * `derivedFrom === 'escape_scope'`. Absent for other derivations.
   * Permission-diff's rationale string names the form so the user
   * knows WHY the tier was downgraded. Optional + additive in the 0.x
   * UNSTABLE schema (added in 0.3.0 post-release under the "UNSTABLE
   * pre-1.0" disclaimer; documented in packages/cli/README.md).
   */
  escapeForm?: ApiUsageEscapeForm;
}

export type EntryPointKind =
  | 'background_service_worker'
  | 'content_script'
  | 'popup_html'
  | 'options_html'
  | 'side_panel_html'
  | 'action_popup_script'
  | 'web_accessible_script'
  | 'imported_module'
  | 'unknown';

export interface EntryPoint {
  kind: EntryPointKind;
  /** Path relative to the extension root. */
  file: string;
  /** Where in the manifest this entry point was declared, if applicable. */
  declaredAt?: SourceLocation;
  /** Matches from content_scripts.matches, if applicable. */
  matches?: string[];
}

export interface UnresolvedReference {
  reason:
    | 'dynamic_import_non_literal'
    | 'unresolved_path'
    | 'parse_error'
    | 'unsupported_syntax'
    | 'binary_or_minified'
    | 'file_missing'
    // regression coverage: a network URL literal arg that is fully
    // dynamic (a variable, concatenation, or template-literal whose
    // literal prefix has no usable host). Honest non-detection — the
    // caller cannot use this for host-scope narrowing, but the LOW
    // note tells the user a network call exists at this site.
    | 'dynamic_network_url_non_literal'
    // regression coverage: a literal CJS / ESM bare module specifier
    // (e.g., `require('left-pad')`, `import 'lodash'`). The analyzer
    // does not implement node_modules resolution; a LOW unresolved
    // record is emitted so the user knows the import was seen.
    | 'bare_module_specifier_not_resolved';
  from: SourceLocation;
  /** The raw specifier or path, if known. */
  specifier?: string;
  message?: string;
}

/** Raw manifest.json contents we care about, plus where each field is in the file. */
export interface ManifestAnalysis {
  manifestPath: string;
  /** Raw parsed JSON. */
  raw: Record<string, unknown>;
  manifestVersion: number | null;
  name?: string;
  version?: string;
  permissions: DeclaredString[];
  optionalPermissions: DeclaredString[];
  hostPermissions: DeclaredString[];
  optionalHostPermissions: DeclaredString[];
  contentSecurityPolicy?: string | Record<string, string>;
  backgroundServiceWorker?: DeclaredString;
  contentScripts: DeclaredContentScript[];
  actionPopupHtml?: DeclaredString;
  optionsHtml?: DeclaredString;
  /**
   * side-panel support: `side_panel.default_path` HTML
   * entry point. Parsed the same way as action popup and options
   * pages; the HTML walker turns its `<script src=...>` references
   * into script entry points with kind='side_panel_html'. Optional —
   * undefined when the manifest declares no side panel.
   */
  sidePanelHtml?: DeclaredString;
  webAccessibleResources: DeclaredString[];
  /** Paths from declarative_net_request.rule_resources[].path, if present. */
  declarativeNetRequestRuleResources: DeclaredString[];
  /** Notes emitted during manifest parsing (warnings, schema oddities). */
  notes: AnalysisNote[];
}

export interface DeclaredString {
  value: string;
  loc: SourceLocation;
}

export interface DeclaredContentScript {
  matches: string[];
  js: DeclaredString[];
  css: DeclaredString[];
  runAt?: string;
  loc: SourceLocation;
}

export interface AnalysisNote {
  level: 'info' | 'warn' | 'error';
  message: string;
  loc?: SourceLocation;
}

/**
 * Structured summary of a declarativeNetRequest rule resource JSON file.
 * Populated when the analyzer could open and parse the referenced file;
 * `status` records what happened.
 */
export interface DnrRuleSetSummary {
  /** Path relative to the extension root, as declared in the manifest. */
  path: string;
  /** Where the path was declared in manifest.json. */
  declaredAt: SourceLocation;
  /** What happened when we tried to read/parse the file. */
  status: 'parsed' | 'file_missing' | 'parse_error' | 'too_large' | 'not_an_array';
  /** Total number of rules in the file (0 when not parsed). */
  ruleCount: number;
  /** urlFilter string literals collected across rules. */
  urlFilters: string[];
  /** Count of rules that use regexFilter. These can't be analyzed for hosts. */
  regexFilterCount: number;
  /** Union of condition.requestDomains across rules. */
  requestDomains: string[];
  /** Union of condition.initiatorDomains across rules. */
  initiatorDomains: string[];
  /** action.type histogram: "block" → N, "redirect" → M, etc. */
  actionTypes: Record<string, number>;
  /** resource-type histogram: "image" → N, "script" → M, etc. */
  resourceTypes: Record<string, number>;
  /** Set to a human-readable reason when status !== 'parsed'. */
  message?: string;
}

/**
 * A statically-extracted network URL literal seen in script code.
 * Used as observed-scope evidence by the host-scope rule and also
 * surfaced for downstream consumers.
 *
 * Only captures string-literal and template-literal-with-literal-prefix
 * URLs. Variable / fully-dynamic URLs are honest non-detection (no
 * record emitted).
 */
export interface NetworkUrlLiteral {
  loc: SourceLocation;
  mechanism: 'fetch' | 'xhr_open' | 'websocket' | 'eventsource' | 'send_beacon' | 'import_scripts';
  /** Full URL when the argument is a string literal. */
  url?: string;
  /**
   * Literal prefix when the argument is a template literal with
   * interpolation. The host is derivable from the prefix; the path is
   * partially dynamic.
   */
  urlPrefix?: string;
}

/**
 * One static call site of `chrome.scripting.executeScript` or the legacy
 * `chrome.tabs.executeScript`. Surfaces the call-shape so downstream rules
 * (e.g. host-scope observed-signal widening) can reason about what the
 * extension actually injects.
 *
 * Regression coverage. Fields renamed in executeScript schema update to
 * match the documented contract:
 *   - `loc` → `site`. Same SourceLocation, just a clearer name.
 *   - top-level `targetReason` removed; the reason is now nested as
 *     `target.reason` and the discriminant `target.resolved: boolean`
 *     replaces the loose `null` shape.
 *   - `origin: 'tabs_legacy'` → `'tabs-legacy'` to match the review's
 *     requested kebab-case form.
 *
 * The schema bumps to 0.x — UNSTABLE; consumers reading `--json` output
 * must update for these renames.
 */
export interface ExecuteScriptInjection {
  /** Where the call lives. (Renamed from `loc` in regression coverage.) */
  site: SourceLocation;
  /**
   * 'scripting' for chrome.scripting.executeScript;
   * 'tabs-legacy' (kebab-case, regression coverage) for the deprecated
   * chrome.tabs.executeScript MV2 form.
   */
  origin: 'scripting' | 'tabs-legacy';
  /**
   * Statically resolved target details when possible. The discriminant
   * `resolved` distinguishes a successful extraction from a partial /
   * non-literal target.
   *
   *   - `{ resolved: true, tabId?, frameIds?, documentIds?, allFrames? }`
   *     when the target object literal was present and at least one
   *     field could be statically reduced. Each known field is set;
   *     unknown fields are absent.
   *   - `{ resolved: false, reason: '...' }` when the target couldn't
   *     be statically reduced. Reason values:
   *       'no_target_property'        — target object had no `target` key
   *       'target_not_object_literal' — target was a non-literal expression
   *       'first_arg_not_object_literal' — call's first arg wasn't an object literal
   *       'no_details_arg'            — legacy: missing details object
   *       'details_not_object_literal' — legacy: details was non-literal
   */
  target: ExecuteScriptTargetResolved | ExecuteScriptTargetUnresolved;
  /** Statically resolvable files[]; null if absent or non-literal. */
  files: string[] | null;
  /** True if a func / function parameter was provided (modern API). */
  func: boolean;
  /** Explicit world value when statically a string literal. */
  world?: 'MAIN' | 'ISOLATED';
  /** Truncated source snippet of the call. */
  snippet?: string;
  /**
   * regression coverage: URL pattern (Chrome match
   * pattern or literal URL prefix) contributed to host-scope observed
   * scope when `target.tabId` was threaded through a statically
   * analyzable surrounding `chrome.tabs.query({url: <literal>}, cb)`
   * callback — i.e. the executeScript call lives inside the callback
   * of a tabs.query whose `url` filter is a literal. Only set when the
   * analyzer can prove the thread locally (same callback); otherwise
   * absent. When present, host-scope.ts contributes the pattern to
   * observed scope instead of emitting a LOW caveat for this call
   * site.
   */
  contributedHostPattern?: string;
}

export interface ExecuteScriptTargetResolved {
  resolved: true;
  /** Statically known tabId (number literal) when present. */
  tabId?: number;
  /** Statically known frameIds (number-literal array). */
  frameIds?: number[];
  /** Statically known documentIds (string-literal array). */
  documentIds?: string[];
  /** True if `allFrames: true` literal was provided. */
  allFrames?: boolean;
}

export interface ExecuteScriptTargetUnresolved {
  resolved: false;
  /**
   * Why the target couldn't be statically reduced. See the
   * ExecuteScriptInjection.target doc for the value vocabulary.
   */
  reason: string;
}

/** @deprecated regression coverage: use ExecuteScriptTargetResolved. Re-exported only for type-import compatibility. */
export type ExecuteScriptTarget = ExecuteScriptTargetResolved;

/** Output of the parser package as a whole. */
export interface ParserReport {
  extensionRoot: string;
  manifest: ManifestAnalysis;
  entryPoints: EntryPoint[];
  apiUsages: ApiUsage[];
  unresolved: UnresolvedReference[];
  /** Files the parser successfully walked. */
  scannedFiles: string[];
  /** Files the parser opened but could not parse. */
  unparseableFiles: string[];
  /** Files referenced as HTML entry points (popup, options). */
  htmlFiles: string[];
  /** Summaries of DNR rule resources referenced from the manifest, if any. */
  dnrRuleSets: DnrRuleSetSummary[];
  /**
   * Static call-shape evidence for chrome.scripting.executeScript and
   * chrome.tabs.executeScript (legacy). One entry per call site.
   */
  executeScriptInjections: ExecuteScriptInjection[];
  /**
   * Network URL literals seen in script code (fetch / XHR.open /
   * WebSocket / EventSource / sendBeacon / importScripts).
   * Consumed by the host-scope rule as additional observed-scope
   * evidence beyond content_scripts and DNR.
   */
  networkUrlLiterals: NetworkUrlLiteral[];
  /**
   * Files the analyzer could only partially analyze, and the reason
   * why. Regression coverage. Includes
   * minified files whose source maps were resolvable, missing, or
   * invalid; and minified files with no source map at all.
   *
   * Two rules engine consumers handle this list differently (A later cleanup corrects the prior single-line summary that
   * falsely described both rules as "cap at MEDIUM"):
   *
   *   - permission-diff.ts CAPS `declared_and_used` findings at
   *     MEDIUM when evidence originates in a file with a non-
   *     `source_map_resolved` reason. HIGH (direct / local_alias /
   *     destructure evidence) becomes MEDIUM; MEDIUM (cross_module /
   *     escape_scope) stays MEDIUM. The rationale cites the file +
   *     reason + the source-map fix path.
   *
   *   - host-scope.ts DOWN-WEIGHTS overbroad-host findings one tier
   *     when evidence originates in such a file: MEDIUM → LOW (and
   *     HIGH → MEDIUM if a HIGH host-scope tier ever existed, which
   *     it currently doesn't). The rationale is parallel but the
   *     ceiling/floor is different: host-scope's own tier ceiling is
   *     MEDIUM, so the practical effect is MEDIUM → LOW. The same
   *     source_map_resolved exception applies.
   *
   * `source_map_resolved` findings were already remapped to their
   * original source positions in the parser before emission, so
   * neither rule applies its cap/down-weight — the remapping recovers
   * full-confidence locations.
   */
  partiallyAnalyzedFiles: PartiallyAnalyzedFile[];
  notes: AnalysisNote[];
}

/** source-map remapping. */
export interface PartiallyAnalyzedFile {
  /** Path relative to the extension root. */
  path: string;
  /**
   * Why the file couldn't be fully analyzed. Each value pins a
   * distinct fix path:
   *   - 'minified_no_source_map' → bundle ships without a map; ask the
   *     extension author to enable source maps.
   *   - 'source_map_missing'     → minified file references a map that
   *     isn't on disk; the build forgot to emit it.
   *   - 'source_map_invalid'     → map exists but isn't valid JSON, OR
   *     parses but references sources not present on disk.
   *   - 'source_map_resolved'    → map exists, is valid, and references
   *     source files that resolve on disk. The parser remaps every
   *     finding originating in this minified file back to the original
   *     source position via the map; resolved sources are listed below.
   */
  reason:
    | 'minified_no_source_map'
    | 'source_map_missing'
    | 'source_map_invalid'
    | 'source_map_resolved';
  /** Resolved source-map path when applicable. */
  sourceMapPath?: string;
  /**
   * For `source_map_resolved`: extension-root-relative paths of the
   * original source files referenced by the map. Empty for other
   * reasons.
   */
  resolvedSources?: string[];
}

/** Permission-diff finding, one per declared-or-suspected permission. */
export interface PermissionFinding {
  permission: string;
  /** Where the permission was declared in the manifest, if declared. */
  declaredAt?: SourceLocation;
  status:
    | 'declared_and_used'
    | 'declared_no_evidence'
    | 'declared_manifest_wired'
    | 'undeclared_but_used'
    | 'declared_unknown_family';
  confidence: ConfidenceLevel;
  evidence: ApiUsage[];
  /** Plain-English explanation for the status/confidence. */
  note: string;
}

export type RemoteCodeKind =
  | 'html_remote_script_src'
  | 'eval_call'
  | 'function_constructor'
  | 'dynamic_import_remote_url'
  | 'dynamic_import_unresolved'
  | 'fetch_into_eval_shape'
  | 'remote_worker'
  | 'setTimeout_string_eval'
  | 'document_write_remote_script';

export interface RemoteCodeFinding {
  kind: RemoteCodeKind;
  loc: SourceLocation;
  confidence: ConfidenceLevel;
  explanation: string;
  /** Short source snippet or URL, truncated. */
  snippet?: string;
}

export type HostScopeKind = 'overbroad_host_permission';

export interface HostScopeFinding {
  kind: HostScopeKind;
  confidence: ConfidenceLevel;
  /** The broad host patterns as declared in the manifest. */
  declaredPatterns: DeclaredString[];
  /** The narrower observed scope (e.g. content_scripts match patterns). */
  observedPatterns: string[];
  /** Where the declaration lives, for quick navigation. */
  declaredAt?: SourceLocation;
  explanation: string;
}

export interface RuleResult {
  permissionFindings: PermissionFinding[];
  remoteCodeFindings: RemoteCodeFinding[];
  hostScopeFindings: HostScopeFinding[];
  /** Caveats the rules engine wants surfaced in output. */
  caveats: AnalysisNote[];
}

/**
 * Semantic version of the JSON-report schema this build emits. A compatibility update promoted the schema from the
 * un-versioned `$id = report-0.x.json` to honest semver-shaped
 * versioning inside the 0.x band. See packages/cli/schema/report.schema.json
 * `$id`, packages/cli/README.md for the per-version changelog, and
 * `AnalyzerReport.schemaVersion` for the runtime-emitted value.
 */
export const REPORT_SCHEMA_VERSION = '0.3.1' as const;

/** Full analyzer output. */
export interface AnalyzerReport {
  /**
   * regression coverage: semver-shaped schema version of this
   * emitted report. Downstream consumers can key behavior on it. See
   * REPORT_SCHEMA_VERSION for the source of truth.
   */
  schemaVersion: string;
  parser: ParserReport;
  rules: RuleResult;
}

/**
 * Kind of corpus entry.
 *   control_fixture — small synthetic extension authored in this repo.
 *   real            — verbatim copy of an upstream extension.
 *   real_partial    — subset of a real upstream extension; manifest verbatim
 *                     but some referenced files not vendored. Documented
 *                     in a PROVENANCE.md next to the entry.
 *   derived_real    — small, documented modification of an upstream sample.
 *                     Documented in a DERIVED.md next to the entry.
 */
export type CorpusEntryKind = 'control_fixture' | 'real' | 'real_partial' | 'derived_real';

/** Hand-authored expectation for a corpus extension. */
export interface CorpusExpectation {
  /** Human-readable id, e.g. "control-popup-only". */
  id: string;
  /** Classification used by the scorecard. */
  kind?: CorpusEntryKind;
  /** Source URL or description. */
  source: string;
  /** Short description of the extension shape. */
  shape: string;
  /** Directory relative to repo root holding the extension. */
  path: string;
  declaredPermissions: string[];
  declaredHostPermissions: string[];
  expectedUsedPermissions: string[];
  expectedUnusedPermissions: string[];
  /**
   * Each entry is either a plain permission name (in which case the test only
   * asserts presence) or an object asserting a specific confidence tier. Use
   * the object form when the tier matters (e.g. `tabs` undeclared should be
   * MEDIUM, not HIGH).
   */
  expectedUndeclaredButUsed: Array<string | { permission: string; confidence: ConfidenceLevel }>;
  expectedRemoteCodeKinds: RemoteCodeKind[];
  /**
   * Host-scope findings the expectation asserts. Entries may either be a kind
   * string (existence only) or an object with confidence.
   */
  expectedHostScopeFindings?: Array<
    HostScopeKind | { kind: HostScopeKind; confidence: ConfidenceLevel }
  >;
  knownAmbiguities: string[];
  notes: string;
}

/** Known Chrome permission families the engine reasons about directly. */
export const KNOWN_PERMISSION_FAMILIES = [
  // Initial set (initial analyzer work)
  'tabs',
  'storage',
  'scripting',
  'runtime',
  'activeTab',
  'declarativeNetRequest',
  'alarms',
  'notifications',
  'contextMenus',
  'bookmarks',
  'history',
  'webNavigation',
  'identity',
  'cookies',
  'downloads',
  // Some are "partial" (clipboard*, see permission-map).
  'webRequest',
  'offscreen',
  'unlimitedStorage',
  'clipboardRead',
  'clipboardWrite',
  'management',
  'topSites',
  'tts',
  'tabGroups',
  'debugger',
] as const;

export type KnownPermissionFamily = (typeof KNOWN_PERMISSION_FAMILIES)[number];
