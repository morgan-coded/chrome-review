import { readFileSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, normalize, relative } from 'node:path';
import { parse as babelParse, type ParserOptions } from '@babel/parser';
import traverseImport, { type NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import { TraceMap, originalPositionFor } from '@jridgewell/trace-mapping';
import type {
  ApiUsage,
  ApiUsageDerivation,
  ApiUsageEscapeForm,
  ExecuteScriptInjection,
  ExecuteScriptTargetResolved,
  NetworkUrlLiteral,
  PartiallyAnalyzedFile,
  RemoteCodeFinding,
  SourceLocation,
  UnresolvedReference,
} from '@chrome-review/types';

/**
 * side-panel support: `@babel/traverse` ships as CJS and
 * under `esModuleInterop` TypeScript sees it as the default export.
 * At runtime, depending on the loader / bundler, the same import can
 * resolve as either the function itself OR an `{ default: <function> }`
 * wrapper. The well-typed way to bridge that is a `unknown` double-cast
 * to the explicit dual shape, then unwrap. No `any` is used here (an
 * earlier review flagged this site as "the last `any`"; on HEAD it is
 * `unknown`-typed and a stale `eslint-disable @typescript-eslint/no-explicit-any`
 * comment that used to sit above this block has been removed
 * after verifying lint stays clean without it). If a future Babel
 * release drops the CJS interop requirement, this whole block
 * collapses to `const traverse = traverseImport;`.
 */
const traverse: typeof traverseImport = ((
  traverseImport as unknown as { default?: typeof traverseImport }
).default ?? traverseImport) as typeof traverseImport;

const JS_EXTS = ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'];

export interface WalkResult {
  apiUsages: ApiUsage[];
  remoteFindings: RemoteCodeFinding[];
  unresolved: UnresolvedReference[];
  scannedFiles: string[];
  unparseableFiles: string[];
  /** Files referenced via static imports / string-literal dynamic imports that we queued. */
  followedImports: string[];
  /** Static executeScript call-shape evidence. */
  executeScriptInjections: ExecuteScriptInjection[];
  /** Network URL literals seen in script code. */
  networkUrlLiterals: NetworkUrlLiteral[];
  /** Files only partially analyzed; honest non-detection. */
  partiallyAnalyzedFiles: PartiallyAnalyzedFile[];
}

interface WalkContext {
  extensionRoot: string;
  scanned: Set<string>;
  unparseable: Set<string>;
  apiUsages: ApiUsage[];
  remoteFindings: RemoteCodeFinding[];
  unresolved: UnresolvedReference[];
  followed: string[];
  executeScriptInjections: ExecuteScriptInjection[];
  networkUrlLiterals: NetworkUrlLiteral[];
  partiallyAnalyzedFiles: PartiallyAnalyzedFile[];
  /** Phase-1 cache: relPath → parsed file info. */
  parsed: Map<string, ParsedFile>;
}

interface ParsedFile {
  ast: t.File;
  source: string;
  /**
   * Top-level `const X = <chrome-or-alias-expr>` and destructured forms
   * collected from this file's program body. Identifier name → chrome
   * path + how the binding was introduced. `via` distinguishes simple-identifier (`const X =
   * chrome`) from destructured (`const { tabs } = chrome`); the
   * downstream alias map uses this to set the ApiUsage derivedFrom
   * field correctly.
   */
  localAliases: Map<string, { path: string[]; via: 'identifier' | 'destructure' }>;
  /**
   * regression coverage: bindings of chrome we found OUTSIDE the
   * top-level-const happy path — top-level let/var, function-scoped
   * const, block-scoped const, etc. These are not provably immutable
   * within a simple scope (let can be reassigned; function-scope
   * bindings escape via callbacks); the analyzer detects usages
   * through them but tags the resulting ApiUsage with derivedFrom=
   * 'escape_scope' so the rules engine knows to degrade tier.
   *
   * regression coverage tags each entry with the specific escape
   * form (`top_level_let`, `function_scope`, `rebinding`,
   * `return_escape`, ...) so the rules engine can tell the user WHICH
   * form triggered the MEDIUM-tier downgrade.
   */
  escapeAliases: Map<string, { path: string[]; form: ApiUsageEscapeForm }>;
  /**
   * regression coverage: chrome aliases stored into an object
   * property (`obj.api = chrome`, `obj.tabs = chrome.tabs`, etc.).
   * Keys are dotted member paths like "obj.api"; values are the
   * chrome path the member resolves to. Consumed by
   * readMemberChainWithAliases as a longest-prefix match so
   * `obj.api.tabs.query()` resolves as chrome.tabs.query with
   * derivedFrom='escape_scope'. Honest non-detection for chains
   * rooted at an Identifier we can't statically prove is the same
   * `obj` as in the assignment (shadowing, reassignment) — we
   * conservatively emit escape_scope and let the user review.
   *
   * regression coverage: carries the escape form (always
   * `'object_property_store'` for this map) so the rules engine can
   * name the form in its rationale.
   */
  escapeMemberAliases: Map<string, { path: string[]; form: ApiUsageEscapeForm }>;
  /**
   * Bindings this file `export`s that resolve to a chrome path. Used by
   * importing modules to set up cross-module aliases (MEDIUM tier).
   */
  exportedAliases: Map<string, string[]>;
  /** Static `import` statements declared by this file. */
  staticImports: ImportRecord[];
  /**
   * When this file was a minified bundle whose source map resolved
   * (regression coverage), the loaded TraceMap. emitFromFile
   * uses it to remap every finding's loc back to the original source
   * position before emission. Null otherwise.
   */
  traceMap: TraceMap | null;
  /**
   * When `traceMap` is set, the `mapDir` is the directory containing the
   * source map file relative to the extension root. Used to resolve
   * source paths returned by the map.
   */
  mapDir: string | null;
}

interface ImportRecord {
  /** Resolved file path relative to extensionRoot, or null if external/unresolved. */
  resolvedFile: string | null;
  /** Original specifier as written. */
  specifier: string;
  bindings: ImportBinding[];
}

interface ImportBinding {
  /** Name as exported from the source module ('default' or '*' have special meaning). */
  imported: string;
  /** Name as bound locally. */
  local: string;
}

/** Per-file alias resolution map used during phase 2. */
type AliasMap = Map<
  string,
  { path: string[]; derivation: ApiUsageDerivation; escapeForm?: ApiUsageEscapeForm }
>;

/**
 * Walk from a set of entry-point files, following static and literal dynamic
 * imports. AST-based detection of chrome.* / browser.* API usage and a
 * handful of obviously risky remote-code shapes.
 *
 * Two-pass internally:
 *   Phase 1 — parse every reachable file once; collect imports, file-local
 *             aliases, and exported chrome aliases. Cache the AST.
 *   Phase 2 — walk each cached AST emitting ApiUsage (with derivedFrom)
 *             and remote-code findings. Cross-module aliases are wired in
 *             from the phase-1 export map.
 *
 * The two-pass design lets a file's importer know about chrome aliases
 * exported by the imported module, regardless of file-discovery order. See
 * the tier-rationale comment near `buildAliasMapForFile` for HIGH/MEDIUM
 * propagation rules.
 */
export function walkFromEntryPoints(extensionRoot: string, entryFiles: string[]): WalkResult {
  const ctx: WalkContext = {
    extensionRoot,
    scanned: new Set(),
    unparseable: new Set(),
    apiUsages: [],
    remoteFindings: [],
    unresolved: [],
    followed: [],
    executeScriptInjections: [],
    networkUrlLiterals: [],
    partiallyAnalyzedFiles: [],
    parsed: new Map(),
  };

  // Phase 1: parse + collect aliases/exports/imports for every reachable file.
  const phase1Queue = entryFiles.map((f) => normalizeRelative(f));
  while (phase1Queue.length > 0) {
    const next = phase1Queue.shift()!;
    if (ctx.scanned.has(next) || ctx.unparseable.has(next) || ctx.parsed.has(next)) continue;
    const parsed = parseAndCollect(ctx, next);
    if (!parsed) continue; // unparseable / missing — already recorded
    ctx.parsed.set(next, parsed);
    ctx.scanned.add(next);
    // Queue resolved imports for parsing.
    for (const imp of parsed.staticImports) {
      if (imp.resolvedFile && !ctx.parsed.has(imp.resolvedFile)) {
        phase1Queue.push(imp.resolvedFile);
        ctx.followed.push(imp.resolvedFile);
      }
    }
  }

  // Phase 2: walk each cached file emitting usages + remote-code findings.
  for (const [relPath, file] of ctx.parsed) {
    const aliasMap = buildAliasMapForFile(file, ctx.parsed);
    emitFromFile(ctx, relPath, file, aliasMap);
  }

  return {
    apiUsages: ctx.apiUsages,
    remoteFindings: ctx.remoteFindings,
    unresolved: ctx.unresolved,
    scannedFiles: [...ctx.scanned],
    unparseableFiles: [...ctx.unparseable],
    followedImports: ctx.followed,
    executeScriptInjections: ctx.executeScriptInjections,
    networkUrlLiterals: ctx.networkUrlLiterals,
    partiallyAnalyzedFiles: ctx.partiallyAnalyzedFiles,
  };
}

/**
 * Phase 1 worker: read a file off disk, parse it, and extract structural
 * information needed by phase 2. On any error (file missing, too large,
 * minified, parse error) records an UnresolvedReference and returns null;
 * the caller skips the file.
 */
function parseAndCollect(ctx: WalkContext, relPath: string): ParsedFile | null {
  const abs = join(ctx.extensionRoot, relPath);

  let source: string;
  try {
    const st = statSync(abs);
    if (!st.isFile()) {
      ctx.unresolved.push({
        reason: 'file_missing',
        from: { file: relPath },
        specifier: relPath,
        message: 'Expected script file path is not a regular file.',
      });
      return null;
    }
    if (st.size > 5 * 1024 * 1024) {
      ctx.unparseable.add(relPath);
      ctx.unresolved.push({
        reason: 'binary_or_minified',
        from: { file: relPath },
        message: `File is ${(st.size / 1024 / 1024).toFixed(1)}MB — treated as bundled/minified; skipped.`,
      });
      return null;
    }
    source = readFileSync(abs, 'utf8');
  } catch (err) {
    ctx.unresolved.push({
      reason: 'file_missing',
      from: { file: relPath },
      specifier: relPath,
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }

  // regression coverage: minified files are no longer
  // skipped wholesale. We classify their source-map status (so the
  // report still surfaces honest partial coverage) and then attempt to
  // parse + walk them like any other JS file. Babel handles minified
  // input cleanly when it's syntactically valid; the new behavior is:
  //
  //   - source_map_resolved → walk + remap each finding's loc back to
  //     the original source position via the TraceMap. Findings carry
  //     full-confidence original locations and are NOT capped by the
  //     rules engine.
  //   - source_map_missing / source_map_invalid / minified_no_source_map
  //     → walk and emit findings with the minified file:line:col. The
  //     rules engine consumes ParserReport.partiallyAnalyzedFiles and
  //     caps any finding whose evidence originates here at MEDIUM with
  //     a rationale citing partial-analysis origin.
  //
  // Tier rationale (contract, restated in docs/confidence-tiering.md): the
  // upstream choice between "skip silently" (initial analyzer work) and "walk +
  // remap-where-possible + cap-where-not" (this change) is the same
  // honesty trade-off — we now tell the user what we found AND label
  // how much we trust it, rather than dropping the file entirely.
  const minified = looksMinified(source);
  let analysis: MinifiedAnalysis | null = null;
  if (minified) {
    analysis = analyzeMinifiedFile(ctx.extensionRoot, relPath, source);
    ctx.partiallyAnalyzedFiles.push(analysis.partial);
  }

  let ast: t.File;
  try {
    ast = babelParse(source, pickParserOptions(relPath));
  } catch (err) {
    // Parse failed. For minified files this is the legacy "skip and
    // emit unresolved" path; the partiallyAnalyzedFiles entry is
    // already pushed above so the report still tells the user what
    // happened.
    ctx.unparseable.add(relPath);
    ctx.unresolved.push({
      reason: 'parse_error',
      from: { file: relPath },
      message: err instanceof Error ? err.message : String(err),
    });
    if (minified && analysis) {
      // Add a per-file message explaining the partial-analysis status.
      ctx.unresolved.push({
        reason: 'binary_or_minified',
        from: { file: relPath },
        message: messageForMinifiedReason(analysis.partial),
      });
    }
    return null;
  }

  const localAliases = new Map<string, { path: string[]; via: 'identifier' | 'destructure' }>();
  const escapeAliases = new Map<string, { path: string[]; form: ApiUsageEscapeForm }>();
  const escapeMemberAliases = new Map<string, { path: string[]; form: ApiUsageEscapeForm }>();
  const exportedAliases = new Map<string, string[]>();
  const staticImports: ImportRecord[] = [];

  // Top-level statements: ESM imports/exports + ESM aliasing + the
  // top-level CJS forms (`const X = require('./...')`,
  // `module.exports.X = chrome.Y`, etc.). Top-level let/var bindings
  // and function-scoped chrome aliases are collected by
  // collectEscapeScopeAliases below and tagged escape_scope per
  // alias-regression coverage.
  for (const node of ast.program.body) {
    collectFromTopLevelStatement(ctx, relPath, node, localAliases, exportedAliases, staticImports);
  }

  // regression coverage: full-AST traversal that finds
  // chrome aliases declared OUTSIDE the top-level-const happy path —
  // top-level let/var, function-scope (any kind), block-scope. These
  // bindings escape the simple immutable-top-level-const model and
  // get tagged escape_scope. The downstream alias map and emitter
  // treat them as MEDIUM-tier evidence.
  collectEscapeScopeAliases(ast, localAliases, escapeAliases);

  // regression coverage Path A: extend escape
  // detection to cover AssignmentExpression-based forms — specifically
  // the object-property store (`obj.api = chrome`) and the rebinding
  // case where a previously-collected alias is reassigned.
  collectAssignmentEscapeAliases(ast, localAliases, escapeAliases, escapeMemberAliases);

  // regression coverage Path A: same-module returned-
  // alias escape. When a function returns a chrome-rooted binding and a
  // callsite in the same file assigns the return value to a new
  // binding, track that binding as an escape_scope alias with form
  // 'return_escape'. Chain detection is direct-return-only; conditional
  // returns stay unresolved (no silent miss, no false alias).
  collectReturnedAliasEscapeAliases(ast, localAliases, escapeAliases);

  // Full traversal for require() discovery. CJS calls can
  // appear at any depth (function bodies, conditional blocks). Top-level
  // require()s have already been attached to staticImports above with
  // their binding info; here we only add NEW file references for non-top
  // requires so the walker reaches CJS-required code regardless of where
  // the require sits.
  collectCjsRequires(ctx, relPath, ast, staticImports);

  return {
    ast,
    source,
    localAliases,
    escapeAliases,
    escapeMemberAliases,
    exportedAliases,
    staticImports,
    traceMap: analysis?.traceMap ?? null,
    mapDir: analysis?.mapDir ?? null,
  };
}

function collectFromTopLevelStatement(
  ctx: WalkContext,
  relPath: string,
  node: t.Statement,
  localAliases: Map<string, { path: string[]; via: 'identifier' | 'destructure' }>,
  exportedAliases: Map<string, string[]>,
  staticImports: ImportRecord[],
): void {
  // const X = chrome / const { tabs } = chrome
  // const X = require('./foo')   / const { Y } = require('./foo')
  if (t.isVariableDeclaration(node) && node.kind === 'const') {
    for (const d of node.declarations) {
      if (!d.init) continue;
      // ESM-style alias: RHS resolves to chrome / chrome.X via known aliases.
      const path = resolveExpressionToChromePath(d.init, flattenLocalAliases(localAliases));
      if (path) {
        collectAliasesFromPattern(d.id, path, localAliases);
        continue;
      }
      // CJS-style import: RHS is `require('literal')`. Treat as a synthetic
      // ImportRecord so the file is queued for parsing AND the binding can
      // pick up cross-module aliases just like an ESM import would. Honest
      // partial coverage: missing-target literal requires are flagged here
      // so the full-AST traversal in collectCjsRequires (which also sees
      // this call) can dedupe via seenSpecs.
      const cjs = matchCjsRequireCall(d.init);
      if (cjs) {
        const resolved = resolveLocalImport(ctx.extensionRoot, relPath, cjs.specifier);
        const bindings: ImportBinding[] = [];
        if (t.isIdentifier(d.id)) {
          // const X = require('./foo'); — module-default binding. We use
          // the synthetic name 'module.exports' to match the CJS export
          // side (set when helpers.js does `module.exports = chrome`).
          bindings.push({ imported: 'module.exports', local: d.id.name });
        } else if (t.isObjectPattern(d.id)) {
          // const { foo, bar: baz } = require('./foo');
          for (const prop of d.id.properties) {
            if (
              t.isObjectProperty(prop) &&
              !prop.computed &&
              (t.isIdentifier(prop.key) || t.isStringLiteral(prop.key)) &&
              t.isIdentifier(prop.value)
            ) {
              const importedName = t.isIdentifier(prop.key) ? prop.key.name : prop.key.value;
              bindings.push({ imported: importedName, local: prop.value.name });
            }
          }
        }
        staticImports.push({ resolvedFile: resolved, specifier: cjs.specifier, bindings });
        if (!resolved && isLocalLookingSpecifier(cjs.specifier)) {
          ctx.unresolved.push({
            reason: 'unresolved_path',
            from: nodeLoc(d.init, relPath),
            specifier: cjs.specifier,
            message: 'CJS require() specifier could not be resolved to a local file.',
          });
        } else if (!resolved && !isLocalLookingSpecifier(cjs.specifier)) {
          // regression coverage: a bare module specifier
          // (e.g., `require('left-pad')` or `require('@scope/pkg')`).
          // The analyzer does not implement node_modules resolution;
          // emit a LOW unresolved record so the import is not silently
          // dropped.
          ctx.unresolved.push({
            reason: 'bare_module_specifier_not_resolved',
            from: nodeLoc(d.init, relPath),
            specifier: cjs.specifier,
            message: `CJS require('${cjs.specifier}') is a bare module specifier; the analyzer does not resolve node_modules. The import is recorded but its module's chrome.* usage is NOT walked. To audit this dependency, inspect node_modules/${cjs.specifier}/ manually.`,
          });
        }
      }
    }
    return;
  }

  // CJS export forms at top-level:
  //   module.exports = chrome.X
  //   module.exports.X = chrome.Y
  //   exports.X = chrome.Y
  // For each, if the RHS resolves to a chrome path, populate exportedAliases
  // with the corresponding key. We use the synthetic 'module.exports' key
  // for whole-module assignment so the importer-side `const X = require(...)`
  // can pick it up.
  if (t.isExpressionStatement(node)) {
    const expr = node.expression;
    if (t.isAssignmentExpression(expr) && expr.operator === '=') {
      const exportName = matchCjsExportTarget(expr.left);
      if (exportName !== null) {
        const flat = flattenLocalAliases(localAliases);
        const path = resolveExpressionToChromePath(expr.right, flat);
        if (path) {
          exportedAliases.set(exportName, path);
        } else if (t.isObjectExpression(expr.right) && exportName === 'module.exports') {
          // module.exports = { X: chrome.Y, Z: chrome.W }
          for (const prop of expr.right.properties) {
            if (
              t.isObjectProperty(prop) &&
              !prop.computed &&
              (t.isIdentifier(prop.key) || t.isStringLiteral(prop.key))
            ) {
              const keyName = t.isIdentifier(prop.key) ? prop.key.name : prop.key.value;
              if (t.isExpression(prop.value)) {
                const valuePath = resolveExpressionToChromePath(prop.value, flat);
                if (valuePath) exportedAliases.set(keyName, valuePath);
              }
            }
          }
        }
      }
    }
  }

  // export const X = chrome / export const { tabs } = chrome
  if (t.isExportNamedDeclaration(node) && node.declaration) {
    if (t.isVariableDeclaration(node.declaration) && node.declaration.kind === 'const') {
      for (const d of node.declaration.declarations) {
        if (!d.init) continue;
        const path = resolveExpressionToChromePath(d.init, flattenLocalAliases(localAliases));
        if (!path) continue;
        // Collect into BOTH localAliases (so this file can use the binding
        // with HIGH tier) AND exportedAliases (so other files importing it
        // can use it with MEDIUM tier).
        const before = new Map(localAliases);
        collectAliasesFromPattern(d.id, path, localAliases);
        for (const [name, info] of localAliases) {
          if (!before.has(name)) exportedAliases.set(name, info.path);
        }
      }
    }
    return;
  }

  // export { foo, bar as baz } — re-export of existing local bindings.
  if (t.isExportNamedDeclaration(node) && !node.declaration && !node.source) {
    for (const spec of node.specifiers) {
      if (
        t.isExportSpecifier(spec) &&
        t.isIdentifier(spec.local) &&
        t.isIdentifier(spec.exported)
      ) {
        const localInfo = localAliases.get(spec.local.name);
        if (localInfo) exportedAliases.set(spec.exported.name, localInfo.path);
      }
    }
    return;
  }

  // import X from './foo' / import { Y, Z as W } from './foo'
  if (t.isImportDeclaration(node)) {
    const spec = node.source.value;
    // Remote imports are flagged as remote-code findings during phase 2;
    // phase 1 only wires up local-file imports for alias propagation.
    if (/^https?:\/\//i.test(spec)) {
      return;
    }
    const resolved = resolveLocalImport(ctx.extensionRoot, relPath, spec);
    const bindings: ImportBinding[] = [];
    for (const s of node.specifiers) {
      if (t.isImportSpecifier(s)) {
        const importedName = t.isIdentifier(s.imported)
          ? s.imported.name
          : t.isStringLiteral(s.imported)
            ? s.imported.value
            : null;
        if (importedName !== null) {
          bindings.push({ imported: importedName, local: s.local.name });
        }
      } else if (t.isImportDefaultSpecifier(s)) {
        bindings.push({ imported: 'default', local: s.local.name });
      } else if (t.isImportNamespaceSpecifier(s)) {
        bindings.push({ imported: '*', local: s.local.name });
      }
    }
    staticImports.push({ resolvedFile: resolved, specifier: spec, bindings });
    return;
  }
}

/**
 * If `node` is a CallExpression `require('literal')`, return the literal
 * specifier; otherwise null. Non-literal `require(varName)` returns null —
 * the caller emits an UnresolvedReference for those during the full
 * traversal in collectCjsRequires.
 */
function matchCjsRequireCall(node: t.Node): { specifier: string } | null {
  if (!t.isCallExpression(node)) return null;
  if (!t.isIdentifier(node.callee, { name: 'require' })) return null;
  const arg = node.arguments[0];
  if (arg && t.isStringLiteral(arg)) return { specifier: arg.value };
  return null;
}

/**
 * If `lhs` is a CJS export target, return the export name.
 *   module.exports          → 'module.exports'
 *   module.exports.X        → 'X'
 *   exports.X               → 'X'
 *   anything else           → null
 */
function matchCjsExportTarget(lhs: t.Node): string | null {
  // module.exports
  if (
    t.isMemberExpression(lhs) &&
    !lhs.computed &&
    t.isIdentifier(lhs.object, { name: 'module' }) &&
    t.isIdentifier(lhs.property, { name: 'exports' })
  ) {
    return 'module.exports';
  }
  // module.exports.X
  if (
    t.isMemberExpression(lhs) &&
    !lhs.computed &&
    t.isMemberExpression(lhs.object) &&
    !lhs.object.computed &&
    t.isIdentifier(lhs.object.object, { name: 'module' }) &&
    t.isIdentifier(lhs.object.property, { name: 'exports' }) &&
    t.isIdentifier(lhs.property)
  ) {
    return lhs.property.name;
  }
  // exports.X
  if (
    t.isMemberExpression(lhs) &&
    !lhs.computed &&
    t.isIdentifier(lhs.object, { name: 'exports' }) &&
    t.isIdentifier(lhs.property)
  ) {
    return lhs.property.name;
  }
  return null;
}

/**
 * Full-AST traversal collecting CJS require() calls.
 *
 * For literal `require('./foo.js')` calls discovered ANYWHERE in the
 * file (not just top-level), add an ImportRecord so the file is queued
 * for parsing. The bindings array is empty here — top-level
 * `const X = require(...)` already populated bindings via
 * collectFromTopLevelStatement; non-top-level requires don't establish
 * cross-module aliases anyway.
 *
 * For non-literal requires (variable arg, concatenation, template with
 * interpolation): emit a LOW-confidence UnresolvedReference. Never a
 * silent drop — honest non-detection is the whole point.
 */
function collectCjsRequires(
  ctx: WalkContext,
  relPath: string,
  ast: t.File,
  staticImports: ImportRecord[],
): void {
  const seenSpecs = new Set<string>(staticImports.map((s) => s.specifier));
  traverse(ast, {
    CallExpression(path) {
      const callee = path.node.callee;
      if (!t.isIdentifier(callee, { name: 'require' })) return;
      const arg = path.node.arguments[0];
      if (arg && t.isStringLiteral(arg)) {
        const specifier = arg.value;
        if (/^https?:\/\//i.test(specifier)) {
          // require('https://...') — extremely unusual in extensions; treat
          // as remote import-like. We don't emit a remote-code finding here
          // because phase-2 already covers ImportDeclaration remote URLs.
          // Just record an unresolved reference so it's not a silent drop.
          ctx.unresolved.push({
            reason: 'unresolved_path',
            from: nodeLoc(path.node, relPath),
            specifier,
            message: 'CJS require() with a remote URL specifier; not following.',
          });
          return;
        }
        if (seenSpecs.has(specifier)) return; // already attached at top level
        const resolved = resolveLocalImport(ctx.extensionRoot, relPath, specifier);
        // We add a bindingless ImportRecord so phase 1's queue picks the
        // file up and phase 2 walks it. Cross-module alias propagation only
        // applies to top-level `const X = require(...)`, which is already
        // attached with full bindings by collectFromTopLevelStatement.
        staticImports.push({ resolvedFile: resolved, specifier, bindings: [] });
        seenSpecs.add(specifier);
        if (!resolved && isLocalLookingSpecifier(specifier)) {
          ctx.unresolved.push({
            reason: 'unresolved_path',
            from: nodeLoc(path.node, relPath),
            specifier,
            message: 'CJS require() specifier could not be resolved to a local file.',
          });
        } else if (!resolved && !isLocalLookingSpecifier(specifier)) {
          // regression coverage: bare module specifier in
          // a require() found at any depth.
          ctx.unresolved.push({
            reason: 'bare_module_specifier_not_resolved',
            from: nodeLoc(path.node, relPath),
            specifier,
            message: `CJS require('${specifier}') is a bare module specifier; the analyzer does not resolve node_modules. The import is recorded but its module's chrome.* usage is NOT walked. To audit this dependency, inspect node_modules/${specifier}/ manually.`,
          });
        }
      } else if (arg) {
        // Non-literal require: variable, template-with-interpolation,
        // string concatenation, etc. Emit a LOW unresolved finding.
        // Tier rationale : we cannot statically know what file is
        // being required, so we cannot follow it; reporting honestly
        // beats silently dropping.
        ctx.unresolved.push({
          reason: 'dynamic_import_non_literal',
          from: nodeLoc(path.node, relPath),
          message:
            'CJS require() with non-literal specifier (variable, concatenation, or template); cannot resolve target statically.',
        });
      }
    },
  });
}

/**
 * Resolve an arbitrary expression to a chrome.* / browser.* path, using
 * the file's already-collected aliases as a lookup table. Returns null if
 * the expression doesn't trace to chrome/browser.
 *
 * Examples (with no aliases):
 *   chrome           → ['chrome']
 *   chrome.tabs      → ['chrome', 'tabs']
 *   chrome.tabs.x    → ['chrome', 'tabs', 'x']
 *   browser          → ['browser']
 *   anything-else    → null
 *
 * Examples (with alias `c → ['chrome']`):
 *   c                → ['chrome']
 *   c.tabs           → ['chrome', 'tabs']
 */
function resolveExpressionToChromePath(
  expr: t.Expression,
  knownAliases: Map<string, string[]>,
): string[] | null {
  if (t.isIdentifier(expr)) {
    if (expr.name === 'chrome' || expr.name === 'browser') return [expr.name];
    const known = knownAliases.get(expr.name);
    return known ? [...known] : null;
  }
  if (t.isMemberExpression(expr) && !expr.computed && t.isIdentifier(expr.property)) {
    const objPath = resolveExpressionToChromePath(expr.object as t.Expression, knownAliases);
    if (!objPath) return null;
    return [...objPath, expr.property.name];
  }
  return null;
}

/**
 * Walk a destructuring pattern (Identifier / ObjectPattern) rooted at
 * `rootPath` and add every leaf binding to `out` with its full chrome path.
 *
 * Handles:
 *   const X = chrome              → out['X'] = chrome
 *   const { tabs } = chrome       → out['tabs'] = chrome.tabs
 *   const { tabs: t } = chrome    → out['t'] = chrome.tabs (renamed)
 *   const { tabs: { query } }     → out['query'] = chrome.tabs.query
 */
function collectAliasesFromPattern(
  pattern: t.LVal | t.PatternLike,
  rootPath: string[],
  out: Map<string, { path: string[]; via: 'identifier' | 'destructure' }>,
  inDestructure = false,
): void {
  if (t.isIdentifier(pattern)) {
    // regression coverage: tag bindings by HOW they were
    // introduced. A bare identifier under a const declaration is
    // 'identifier' (maps to derivedFrom='local_alias' in the alias
    // map). Anything that came through an ObjectPattern is
    // 'destructure' (maps to derivedFrom='destructure'). The
    // distinction matters per the spec — both are HIGH tier today,
    // but the schema's derivedFrom enum requires the right tag.
    out.set(pattern.name, {
      path: rootPath,
      via: inDestructure ? 'destructure' : 'identifier',
    });
    return;
  }
  if (t.isObjectPattern(pattern)) {
    for (const prop of pattern.properties) {
      if (
        t.isObjectProperty(prop) &&
        !prop.computed &&
        (t.isIdentifier(prop.key) || t.isStringLiteral(prop.key))
      ) {
        const keyName = t.isIdentifier(prop.key) ? prop.key.name : prop.key.value;
        const childPath = [...rootPath, keyName];
        if (t.isLVal(prop.value) || t.isPatternLike(prop.value)) {
          collectAliasesFromPattern(prop.value as t.LVal | t.PatternLike, childPath, out, true);
        }
      }
      // RestElement (e.g. const { tabs, ...rest } = chrome) intentionally
      // skipped: ...rest captures the leftover chrome keys, but tracking
      // dynamic property access through it would be guesswork.
    }
    return;
  }
  // ArrayPattern from chrome doesn't apply (chrome isn't iterable); skip.
}

/**
 * Reduce localAliases (which carries `via` tags for downstream
 * derivation tagging) to the flat path map that
 * resolveExpressionToChromePath expects. The function only cares
 * about the chrome path; the via tag isn't relevant to expression
 * resolution.
 */
function flattenLocalAliases(
  localAliases: Map<string, { path: string[]; via: 'identifier' | 'destructure' }>,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [name, info] of localAliases) out.set(name, info.path);
  return out;
}

/**
 * regression coverage: full-AST traversal collecting
 * chrome aliases declared OUTSIDE the top-level-const happy path —
 * top-level let/var, function-scope (any kind), block-scope, etc.
 *
 * Bindings collected here are tagged as `escape_scope` by
 * buildAliasMapForFile (MEDIUM tier). Tier rationale : these
 * bindings escape the simple immutable-top-level-const model. We
 * trust the syntactic mapping enough to detect chrome usage through
 * them, but degrade tier because the binding could be reassigned
 * (let/var) or shadowed in different scopes (function-level).
 *
 * Top-level const aliases that the regular collector already captured
 * are skipped here (so the regular collector's tag wins).
 */
function collectEscapeScopeAliases(
  ast: t.File,
  localAliases: Map<string, { path: string[]; via: 'identifier' | 'destructure' }>,
  escapeAliases: Map<string, { path: string[]; form: ApiUsageEscapeForm }>,
): void {
  const flat = flattenLocalAliases(localAliases);
  traverse(ast, {
    VariableDeclarator(path) {
      const decl = path.node;
      if (!decl.init) return;
      // Find the enclosing VariableDeclaration to read its kind.
      const parent = path.parentPath?.node;
      if (!parent || !t.isVariableDeclaration(parent)) return;

      // Determine if this declarator is at top-level Program scope.
      const grandparent = path.parentPath?.parentPath?.node;
      const isTopLevel: boolean = Boolean(
        t.isProgram(grandparent) ||
        (t.isExportNamedDeclaration(grandparent) &&
          path.parentPath?.parentPath?.parentPath?.node &&
          t.isProgram(path.parentPath.parentPath.parentPath.node)),
      );

      // Top-level const is the "happy path" — skip; it's already
      // collected (and tagged identifier/destructure) by the regular
      // collector.
      if (isTopLevel && parent.kind === 'const') return;

      // Resolve the RHS to a chrome path using the file's already-
      // collected top-level aliases. (We deliberately don't grow the
      // alias graph from escape-scope bindings; that gets spaghetti
      // fast.)
      const chromePath = resolveExpressionToChromePath(decl.init, flat);
      if (!chromePath) return;

      // regression coverage: tag the binding with its specific
      // escape form so permission-diff can name it in the rationale.
      // The form comes from (declarator kind × scope) — each
      // combination maps to a single form value.
      const form: ApiUsageEscapeForm = classifyDeclaratorEscapeForm(parent.kind, isTopLevel, path);

      // Walk the binding's pattern and add every leaf to escapeAliases.
      // We use a temporary local-aliases map to reuse
      // collectAliasesFromPattern, then transfer just the paths.
      const tmp = new Map<string, { path: string[]; via: 'identifier' | 'destructure' }>();
      collectAliasesFromPattern(decl.id, chromePath, tmp);
      for (const [name, info] of tmp) {
        // Don't shadow a top-level alias of the same name — top-level
        // wins at the use site.
        if (localAliases.has(name)) continue;
        if (!escapeAliases.has(name)) escapeAliases.set(name, { path: info.path, form });
      }
    },
  });
}

/**
 * regression coverage: map (declarator kind × scope) to an
 * ApiUsageEscapeForm value:
 *   - top-level `let`   → 'top_level_let'
 *   - top-level `var`   → 'top_level_var'
 *   - function body     → 'function_scope'   (any kind)
 *   - anywhere else     → 'block_scope'      (non-function block — if/while/for/etc.)
 *
 * The top-level-const case is skipped by the caller before this runs,
 * so it's not a possible form here.
 */
function classifyDeclaratorEscapeForm(
  kind: 'var' | 'let' | 'const' | 'using' | 'await using',
  isTopLevel: boolean,
  path: NodePath<t.VariableDeclarator>,
): ApiUsageEscapeForm {
  if (isTopLevel) {
    if (kind === 'let') return 'top_level_let';
    if (kind === 'var') return 'top_level_var';
    // Top-level const shouldn't reach here (filtered earlier); fall
    // through as block_scope if it somehow does.
    return 'block_scope';
  }
  // Non-top-level: distinguish function scope from deeper block scope.
  // findParent stops at the first Function (decl / expr / arrow); if
  // there is none we're inside a module-top-level block (unreachable
  // given the isTopLevel check) so fall through to block_scope.
  const inFunction = path.findParent(
    (p) => p.isFunctionDeclaration() || p.isFunctionExpression() || p.isArrowFunctionExpression(),
  );
  return inFunction ? 'function_scope' : 'block_scope';
}

/**
 * regression coverage Path A: extend escape
 * detection to the two AssignmentExpression-based forms called out in
 * the review:
 *
 *   1. Object-property store: `obj.api = chrome` (or any dotted chain
 *      assignment whose RHS resolves to a chrome path). Downstream uses
 *      like `obj.api.tabs.query()` resolve via the new
 *      `escapeMemberAliases` longest-prefix matcher in
 *      `readMemberChainWithAliases`, emitting escape_scope MEDIUM.
 *      Shadowing or reassignment of `obj` within the file is not
 *      tracked — the conservative posture is to emit escape_scope and
 *      let the user review.
 *   2. Rebinding / reassignment: `let c = chrome; c = somethingElse;`
 *      The `let c = chrome` part is already collected by
 *      `collectEscapeScopeAliases` (non-top-level-const → escape_scope).
 *      The reassignment `c = somethingElse` is the SIGNAL the review
 *      called out: static tracking of `c` is broken post-reassignment.
 *      We leave the alias in place so that uses of `c` still surface
 *      (visible non-detection > silent miss), but the rules engine's
 *      escape_scope note explicitly calls out that the binding may
 *      have been rebound.
 *
 * Return-escape handling lives in a DEDICATED collector —
 * `collectReturnedAliasEscapeAliases` (regression coverage/
 * returned-alias rule) — NOT in `collectEscapeScopeAliases`.
 * `collectEscapeScopeAliases` handles escape forms at the
 * declaration site (top_level_let, top_level_var, function_scope,
 * block_scope). `collectReturnedAliasEscapeAliases` handles the
 * cross-callsite shape: a function returns a chrome-rooted binding,
 * a same-module callsite assigns the return value to a new binding,
 * and the new binding is tracked as escape_scope with
 * form='return_escape'. In-function use of the binding inside a
 * returning function is incidentally covered by the function-scope
 * path of `collectEscapeScopeAliases`, but that does NOT produce
 * `return_escape` — the declaration site produces `function_scope`
 * for uses inside the function body. The `return_escape` form is
 * specifically the callsite-binding case.
 *
 * Tier rationale: all escape forms share the same
 * tier — MEDIUM via escape_scope — because they leave the provably-
 * immutable top-level-const model. The per-form rationale strings in
 * permission-diff.ts tell the user WHICH form was detected.
 */
function collectAssignmentEscapeAliases(
  ast: t.File,
  localAliases: Map<string, { path: string[]; via: 'identifier' | 'destructure' }>,
  escapeAliases: Map<string, { path: string[]; form: ApiUsageEscapeForm }>,
  escapeMemberAliases: Map<string, { path: string[]; form: ApiUsageEscapeForm }>,
): void {
  const flat = flattenLocalAliases(localAliases);
  traverse(ast, {
    AssignmentExpression(path) {
      const node = path.node;
      if (node.operator !== '=') return;

      // Form 1: Object-property store. LHS is a dotted MemberExpression
      // (obj.prop, obj.sub.prop, etc.) with all parts as identifiers.
      if (t.isMemberExpression(node.left)) {
        const dotted = memberExpressionToDottedKey(node.left);
        if (!dotted) return;
        // Only accept RHS that statically resolves to a chrome path
        // (chrome itself, chrome.tabs, a local chrome-alias identifier,
        // or a chain rooted at such an identifier).
        const chromePath = resolveExpressionToChromePath(node.right, flat);
        if (!chromePath) return;
        // Do not overwrite an earlier assignment in the same file
        // (first-writer-wins; subsequent writes are shadowed by the
        // general "we're not tracking re-assignment" posture).
        if (!escapeMemberAliases.has(dotted))
          escapeMemberAliases.set(dotted, { path: chromePath, form: 'object_property_store' });
        return;
      }

      // Form 2: Rebinding of an Identifier previously bound to chrome.
      // If the LHS identifier is already a known alias (either top-
      // level const or escape-scope), we leave the mapping as-is but
      // the presence of a reassignment is the SIGNAL — any alias that
      // was on the top-level-const happy path gets demoted to
      // escape_scope because the binding is no longer immutable. We
      // implement the demotion by moving the mapping from localAliases
      // into escapeAliases (localAliases HIGH-tier → escapeAliases
      // MEDIUM-tier).
      if (t.isIdentifier(node.left)) {
        const name = node.left.name;
        // If the rebinding sets `c = chrome`/`c = chrome.tabs` itself,
        // add `c` to escapeAliases if not already bound. This catches
        // the `let c; c = chrome;` shape where the declarator alone
        // doesn't carry a chrome RHS.
        const chromePath = resolveExpressionToChromePath(node.right, flat);
        if (chromePath && !localAliases.has(name) && !escapeAliases.has(name)) {
          escapeAliases.set(name, { path: chromePath, form: 'assignment_binding' });
          return;
        }
        // Otherwise — e.g. `c = somethingElse` after `let c = chrome` —
        // demote the top-level-const alias (if any) to escape-scope so
        // subsequent uses of `c` reflect the rebinding risk.
        const topLevel = localAliases.get(name);
        if (topLevel) {
          localAliases.delete(name);
          if (!escapeAliases.has(name))
            escapeAliases.set(name, { path: topLevel.path, form: 'rebinding' });
        }
      }
    },
  });
}

/**
 * regression coverage Path A: same-module returned-
 * alias escape.
 *
 * Detection has two phases within this single file:
 *   (A) Scan every function declaration / function expression /
 *       arrow-function-with-an-identifier-binding and check whether
 *       its body directly returns a chrome-rooted binding. "Directly"
 *       means a single unconditional `return <expr>` where `<expr>`
 *       resolves to a chrome path via the function's own locally-
 *       collected aliases, the file-level top-level aliases, or the
 *       literal `chrome` / `browser` identifier. Conditional returns,
 *       ternaries, and returns of computed expressions stay unresolved
 *       (no silent miss, no false alias).
 *   (B) At callsites of such functions in the same file, if the return
 *       value is assigned to a new binding via `const x = f()` / `let x
 *       = f()` / `var x = f()`, record `x` in escapeAliases with
 *       form='return_escape' and the returned chrome path. Destructure
 *       patterns `const { tabs } = f()` are supported for functions
 *       that return a chrome-rooted object (the destructure keys are
 *       resolved against the returned path).
 *
 * Cross-function dataflow, conditional returns, async returns
 * (`return await ...`), and cross-module re-exports are NOT tracked
 * here. Honest non-detection: anything the static flow can't prove
 * stays out of the alias map.
 */
function collectReturnedAliasEscapeAliases(
  ast: t.File,
  localAliases: Map<string, { path: string[]; via: 'identifier' | 'destructure' }>,
  escapeAliases: Map<string, { path: string[]; form: ApiUsageEscapeForm }>,
): void {
  const flat = flattenLocalAliases(localAliases);

  // (A) Collect `name -> returned chrome path` for each qualifying function.
  const returningFunctions = new Map<string, string[]>();
  const handleFunction = (
    path: NodePath<t.FunctionDeclaration | t.FunctionExpression | t.ArrowFunctionExpression>,
  ): void => {
    const fnName = functionDeclaredName(path);
    if (!fnName) return;
    if (returningFunctions.has(fnName)) return;

    // Build a function-local alias map that extends the file's top-
    // level aliases. This handles `function f() { const c = chrome;
    // return c; }` (the `c` is declared inside the fn).
    const fnLocalAliases = new Map<string, string[]>(flat);
    path.traverse({
      VariableDeclarator(subpath) {
        const d = subpath.node;
        if (!d.init) return;
        const p = resolveExpressionToChromePath(d.init, fnLocalAliases);
        if (!p) return;
        if (t.isIdentifier(d.id)) {
          fnLocalAliases.set(d.id.name, p);
        } else if (t.isObjectPattern(d.id)) {
          const tmp = new Map<string, { path: string[]; via: 'identifier' | 'destructure' }>();
          collectAliasesFromPattern(d.id, p, tmp);
          for (const [n, info] of tmp) fnLocalAliases.set(n, info.path);
        }
      },
    });

    // Find the function's return statements that sit directly in the
    // function body (not nested inside closures). We gather them all
    // and only record a returning function if ALL return statements
    // resolve to the same chrome path. This avoids accidentally
    // tracking a partial-return function where one branch returns
    // chrome and another returns an unrelated value.
    const returnedPaths: string[][] = [];
    let sawNonResolving = false;
    path.traverse({
      ReturnStatement(subpath) {
        // Only count returns directly inside the current function —
        // skip returns that belong to nested functions.
        if (subpath.getFunctionParent()?.node !== path.node) return;
        const arg = subpath.node.argument;
        if (!arg) {
          sawNonResolving = true;
          return;
        }
        const p = resolveExpressionToChromePath(arg, fnLocalAliases);
        if (p) returnedPaths.push(p);
        else sawNonResolving = true;
      },
    });
    if (sawNonResolving || returnedPaths.length === 0) return;
    // All returns must resolve to the same chrome path.
    const first = returnedPaths[0]!;
    const allSame = returnedPaths.every(
      (p) => p.length === first.length && p.every((seg, i) => seg === first[i]),
    );
    if (!allSame) return;
    returningFunctions.set(fnName, first);
  };

  traverse(ast, {
    FunctionDeclaration(path) {
      handleFunction(path);
    },
    FunctionExpression(path) {
      handleFunction(path);
    },
    ArrowFunctionExpression(path) {
      handleFunction(path);
    },
  });

  if (returningFunctions.size === 0) return;

  // (B) Find `const x = f()` / `let x = f()` / `var x = f()` (and
  // destructuring variants) where `f` is in `returningFunctions`. Add
  // `x` (or the destructured leaves) to escapeAliases with
  // form='return_escape'.
  traverse(ast, {
    VariableDeclarator(path) {
      const d = path.node;
      if (!d.init || !t.isCallExpression(d.init)) return;
      const callee = d.init.callee;
      if (!t.isIdentifier(callee)) return;
      const returnedPath = returningFunctions.get(callee.name);
      if (!returnedPath) return;
      if (t.isIdentifier(d.id)) {
        const name = d.id.name;
        if (!localAliases.has(name) && !escapeAliases.has(name)) {
          escapeAliases.set(name, { path: returnedPath, form: 'return_escape' });
        }
      } else if (t.isObjectPattern(d.id)) {
        const tmp = new Map<string, { path: string[]; via: 'identifier' | 'destructure' }>();
        collectAliasesFromPattern(d.id, returnedPath, tmp);
        for (const [n, info] of tmp) {
          if (!localAliases.has(n) && !escapeAliases.has(n)) {
            escapeAliases.set(n, { path: info.path, form: 'return_escape' });
          }
        }
      }
    },
  });
}

/**
 * Return the name a function is "declared as" for same-module callsite
 * lookup, or null if it has no statically-determinable name at this
 * declaration site.
 *
 * Supported shapes:
 *   - `function f() {}`                       → 'f'
 *   - `const f = function () {}`              → 'f'
 *   - `const f = () => {}`                    → 'f'
 *   - `export function f() {}` / `export const f = () => {}` → 'f'
 * Unsupported:
 *   - anonymous function expressions used inline (no name to look up).
 *   - method definitions on objects / classes (not a same-module call
 *     target via identifier).
 */
function functionDeclaredName(
  path: NodePath<t.FunctionDeclaration | t.FunctionExpression | t.ArrowFunctionExpression>,
): string | null {
  const node = path.node;
  if (t.isFunctionDeclaration(node) && node.id) return node.id.name;
  const parent = path.parentPath?.node;
  if (parent && t.isVariableDeclarator(parent) && t.isIdentifier(parent.id)) return parent.id.name;
  return null;
}

/**
 * Convert a dotted MemberExpression (obj.prop, a.b.c — all non-computed
 * identifiers) to a dotted string key like "obj.prop" / "a.b.c". Returns
 * null for computed / non-identifier member chains.
 */
function memberExpressionToDottedKey(node: t.MemberExpression): string | null {
  const parts: string[] = [];
  let cur: t.Node = node;
  while (t.isMemberExpression(cur)) {
    if (cur.computed) return null;
    if (!t.isIdentifier(cur.property)) return null;
    parts.unshift(cur.property.name);
    cur = cur.object;
  }
  if (!t.isIdentifier(cur)) return null;
  return [cur.name, ...parts].join('.');
}

/**
 * Build the per-file alias map used during phase 2.
 *
 * Tier rationale:
 *   - Local aliases (file-local `const X = chrome` / destructure) → 'local_alias'.
 *     Bound via const at top-level scope, immutable, source-visible — HIGH-quality.
 *   - Cross-module aliases (file imports a binding from another file that
 *     `export const`'d a chrome reference) → 'cross_module'. The binding
 *     crossed a module boundary; the importing file can't see the
 *     definition without re-traversing the source module. We trust the
 *     mapping enough to detect it but downgrade in permission-diff.
 *
 * Local takes precedence over cross-module on name collision: if a file
 * imports `tabs` from one module AND has its own local `const { tabs } =
 * chrome`, the local wins.
 */
function buildAliasMapForFile(file: ParsedFile, parsed: Map<string, ParsedFile>): AliasMap {
  const out: AliasMap = new Map();
  // regression coverage: top-level const aliases carry a `via` tag from
  // collection time. Map it to the public derivedFrom enum value so
  // ApiUsage faithfully reports HOW the binding was introduced.
  for (const [name, info] of file.localAliases) {
    out.set(name, {
      path: info.path,
      derivation: info.via === 'destructure' ? 'destructure' : 'local_alias',
    });
  }
  // Cross-module imports take precedence over escape-scope (a binding
  // imported from another module is more trustworthy than one declared
  // inside a function body), but not over local top-level aliases.
  for (const imp of file.staticImports) {
    if (!imp.resolvedFile) continue;
    const sourceFile = parsed.get(imp.resolvedFile);
    if (!sourceFile) continue;
    for (const b of imp.bindings) {
      const exportedPath = sourceFile.exportedAliases.get(b.imported);
      if (exportedPath && !out.has(b.local)) {
        out.set(b.local, { path: exportedPath, derivation: 'cross_module' });
      }
    }
  }
  // regression coverage: escape-scope bindings (top-level let/var, any
  // function-scope or block-scope const) fall through if no other
  // alias claimed the name. Tier rationale: we trust the
  // syntactic mapping enough to emit ApiUsage but flag the binding
  // as escape_scope so permission-diff degrades the resulting
  // declared_and_used tier from HIGH to MEDIUM (same rule that
  // applies to cross_module evidence). The parser threads the specific `form` through so ApiUsage.escapeForm names
  // the exact escape shape at emission time.
  for (const [name, info] of file.escapeAliases) {
    if (!out.has(name))
      out.set(name, { path: info.path, derivation: 'escape_scope', escapeForm: info.form });
  }
  return out;
}

/**
 * regression coverage: given a dotted member-chain reader walking
 * upward from a MemberExpression, return the escape-scope member alias
 * that is the LONGEST matching prefix of the chain, or null. Keeps the
 * semantics of readMemberChainWithAliases: prefix lookup mirrors
 * identifier-alias lookup but over dotted paths.
 */
function matchEscapeMemberAlias(
  chain: string[],
  escapeMemberAliases: Map<string, { path: string[]; form: ApiUsageEscapeForm }>,
): { matchedLen: number; chromePath: string[]; form: ApiUsageEscapeForm } | null {
  if (escapeMemberAliases.size === 0) return null;
  // Prefer longer prefixes (more specific alias wins).
  let best: { matchedLen: number; chromePath: string[]; form: ApiUsageEscapeForm } | null = null;
  for (let i = chain.length; i >= 2; i--) {
    const key = chain.slice(0, i).join('.');
    const entry = escapeMemberAliases.get(key);
    if (entry) {
      if (!best || i > best.matchedLen)
        best = { matchedLen: i, chromePath: entry.path, form: entry.form };
    }
  }
  return best;
}

/**
 * Phase 2 worker: emit ApiUsage and remote-code findings for one file.
 * The traversal mirrors the original single-pass walker, with one
 * extension: the MemberExpression visitor consults `aliasMap` to expand
 * aliased / destructured chrome references into their full chrome paths.
 */
function emitFromFile(
  ctx: WalkContext,
  relPath: string,
  file: ParsedFile,
  aliasMap: AliasMap,
): void {
  const { ast, source } = file;

  // regression coverage: snapshot the per-collection lengths BEFORE the
  // traverse so we can post-process just the freshly-emitted entries
  // when this file ships a resolved source map.
  const startApi = ctx.apiUsages.length;
  const startRemote = ctx.remoteFindings.length;
  const startExec = ctx.executeScriptInjections.length;
  const startNet = ctx.networkUrlLiterals.length;
  const startUnresolved = ctx.unresolved.length;

  traverse(ast, {
    MemberExpression(path) {
      // Only report the outermost member expression in a chain so chrome.tabs.query
      // doesn't double-count with its chrome.tabs prefix.
      const parent = path.parentPath?.node;
      if (parent && t.isMemberExpression(parent) && parent.object === path.node) return;

      const chain =
        readMemberChainWithAliases(path.node, aliasMap) ??
        readMemberChainViaEscapeMember(path.node, file.escapeMemberAliases);
      if (!chain) return;
      const root = chain.path[0];
      if (root !== 'chrome' && root !== 'browser') return;
      if (chain.path.length < 2) return;
      const namespace = chain.path[1];
      if (!namespace) return;
      const api = chain.path.join('.');
      ctx.apiUsages.push({
        api,
        namespace,
        loc: nodeLoc(path.node, relPath),
        snippet: truncate(sliceNode(path.node, source), 120),
        derivedFrom: chain.derivation,
        ...(chain.escapeForm ? { escapeForm: chain.escapeForm } : {}),
      });
    },

    CallExpression(path) {
      const callee = path.node.callee;

      // Bare-identifier call where the identifier resolves to a chrome path
      // via deep destructuring, e.g.:
      //   const { tabs: { query } } = chrome;
      //   query({ active: true });
      // We only emit if the alias resolves to chrome.X.Y (length >= 2);
      // a length-1 alias like `c()` where `const c = chrome` would mean
      // calling chrome itself, which is never an API call.
      if (t.isIdentifier(callee)) {
        const aliased = aliasMap.get(callee.name);
        if (
          aliased &&
          (aliased.path[0] === 'chrome' || aliased.path[0] === 'browser') &&
          aliased.path.length >= 2
        ) {
          const namespace = aliased.path[1];
          if (namespace) {
            ctx.apiUsages.push({
              api: aliased.path.join('.'),
              namespace,
              loc: nodeLoc(path.node, relPath),
              snippet: truncate(sliceNode(path.node, source), 120),
              derivedFrom: aliased.derivation,
              ...(aliased.escapeForm ? { escapeForm: aliased.escapeForm } : {}),
            });
          }
        }
      }

      // eval(...)
      if (t.isIdentifier(callee, { name: 'eval' })) {
        if (argsContainFetchCall(path.node.arguments)) {
          ctx.remoteFindings.push({
            kind: 'fetch_into_eval_shape',
            loc: nodeLoc(path.node, relPath),
            confidence: 'HIGH',
            explanation:
              'eval() argument contains a fetch(...) call — code is read from the network and executed. Chrome Web Store disallows executing remotely hosted code in MV3.',
            snippet: truncate(sliceNode(path.node, source), 200),
          });
        } else {
          // Tier rationale:
          //   HIGH for remote-hosted-code requires a STATIC DATA-FLOW LINK
          //   from a network source (fetch/XHR response, remote import,
          //   remote script src, remote worker) into an execution sink.
          //   Bare eval(...) — even with a URL-literal first argument — does
          //   NOT satisfy that link: passing a URL string to eval just runs
          //   that string AS code, it does not fetch the URL. So URL-literal
          //   here is an indicator of a buggy or dead code path, not of
          //   remote execution. We classify as MEDIUM with a specific note.
          //   The argument-contains-fetch and .then(...)-chain shapes above
          //   handle the actual remote-execution dataflow at HIGH.
          const urlLiteral = firstStringLiteralLooksLikeUrl(path.node.arguments);
          ctx.remoteFindings.push({
            kind: 'eval_call',
            loc: nodeLoc(path.node, relPath),
            confidence: 'MEDIUM',
            explanation: urlLiteral
              ? 'eval() invoked on a URL-shaped string literal, but no fetch-to-eval data flow was detected; this is often a bug or unused code, not remote execution. Chrome Web Store still disallows executing remotely hosted code, so confirm the argument is local-only.'
              : 'eval() is called. Chrome Web Store disallows executing remotely hosted code; confirm the argument is local-only.',
            snippet: truncate(sliceNode(path.node, source), 160),
          });
        }
      }

      // new Function(...) handled in NewExpression; also catch bare Function(...)
      if (t.isIdentifier(callee, { name: 'Function' })) {
        if (argsContainFetchCall(path.node.arguments)) {
          ctx.remoteFindings.push({
            kind: 'fetch_into_eval_shape',
            loc: nodeLoc(path.node, relPath),
            confidence: 'HIGH',
            explanation:
              'Function(...) argument contains a fetch(...) call — code is read from the network and executed.',
            snippet: truncate(sliceNode(path.node, source), 200),
          });
        } else {
          // Tier rationale: same as eval() above. A URL string passed to
          // Function() is not a remote-fetch dataflow — it's just code that
          // happens to look like a URL. MEDIUM, not HIGH.
          ctx.remoteFindings.push({
            kind: 'function_constructor',
            loc: nodeLoc(path.node, relPath),
            confidence: 'MEDIUM',
            explanation: 'Function(...) constructor used to build code from a string.',
            snippet: truncate(sliceNode(path.node, source), 160),
          });
        }
      }

      // chrome.scripting.executeScript / chrome.tabs.executeScript
      // call-shape extraction. We only emit ExecuteScriptInjection here for
      // direct chains rooted at chrome/browser; aliased forms are uncommon
      // for scripting.executeScript in the wild and would require alias-
      // resolved member-chain inspection (a future pass).
      const exInj = matchExecuteScriptCall(path, source, relPath);
      if (exInj) ctx.executeScriptInjections.push(exInj);

      // Collect statically-resolvable network URL literals so
      // the host-scope rule can use them as observed-scope evidence.
      collectNetworkUrlLiteral(path.node, relPath, ctx.networkUrlLiterals, ctx.unresolved);

      // Promise-chain shape: <expr>.then(eval | Function | (t)=>eval(t) | ...)
      // — and the chain root is fetch(...). We detect at the outer .then() call.
      if (
        t.isMemberExpression(callee) &&
        !callee.computed &&
        t.isIdentifier(callee.property, { name: 'then' })
      ) {
        for (const arg of path.node.arguments) {
          if (!isEvalLikeReference(arg)) continue;
          if (!receiverChainContainsFetch(callee.object)) continue;
          ctx.remoteFindings.push({
            kind: 'fetch_into_eval_shape',
            loc: nodeLoc(path.node, relPath),
            confidence: 'HIGH',
            explanation:
              'fetch(...).then(...) chain ends in eval / Function — code is read from the network and executed.',
            snippet: truncate(sliceNode(path.node, source), 200),
          });
          break;
        }
      }

      // dynamic import() is CallExpression with callee = Import
      if (t.isImport(callee)) {
        const arg = path.node.arguments[0];
        // template-literal remote import
        //   import(`https://cdn.example.com/${x}.js`)
        // Tier rationale : the URL has a static prefix (https://...)
        // but a dynamic suffix — we KNOW the host but not the full path,
        // and we cannot statically prove what code is loaded. LOW tier
        // with explanation; do NOT escalate to HIGH because we lack a
        // full network-source-to-execution-sink dataflow proof for an
        // arbitrary interpolated path.
        if (arg && t.isTemplateLiteral(arg) && arg.quasis.length > 0) {
          const prefix = arg.quasis[0]?.value.cooked ?? '';
          if (/^https?:\/\//i.test(prefix)) {
            ctx.remoteFindings.push({
              kind: 'dynamic_import_remote_url',
              loc: nodeLoc(path.node, relPath),
              confidence: 'LOW',
              explanation:
                'Dynamic import() with a template-literal specifier whose prefix is a remote URL. Static analysis can see the host but not the full path; the loaded code is partly dynamic. Review manually.',
              snippet: truncate(sliceNode(arg, source), 160),
            });
            return;
          }
        }
        if (arg && t.isStringLiteral(arg)) {
          const spec = arg.value;
          if (/^https?:\/\//i.test(spec)) {
            ctx.remoteFindings.push({
              kind: 'dynamic_import_remote_url',
              loc: nodeLoc(path.node, relPath),
              confidence: 'HIGH',
              explanation: 'Dynamic import() targets a remote URL.',
              snippet: truncate(spec, 160),
            });
          } else {
            // Local dynamic imports: phase 1 already discovered these via
            // the static traversal of imports? No — dynamic imports are
            // call expressions, not ImportDeclarations. Phase 1 missed them.
            // Resolve here so phase-2 visits them. Cross-module aliases from
            // a dynamically-imported module are NOT supported (they require
            // runtime knowledge); we accept that as honest non-detection.
            const resolved = resolveLocalImport(ctx.extensionRoot, relPath, spec);
            if (resolved && !ctx.parsed.has(resolved)) {
              // Late discovery: queue for another parse + walk.
              const parsed = parseAndCollect(ctx, resolved);
              if (parsed) {
                ctx.parsed.set(resolved, parsed);
                ctx.scanned.add(resolved);
                ctx.followed.push(resolved);
                emitFromFile(ctx, resolved, parsed, buildAliasMapForFile(parsed, ctx.parsed));
              }
            } else if (!resolved) {
              ctx.unresolved.push({
                reason: 'unresolved_path',
                from: nodeLoc(path.node, relPath),
                specifier: spec,
                message: 'Dynamic import() specifier could not be resolved to a local file.',
              });
            }
          }
        } else {
          ctx.unresolved.push({
            reason: 'dynamic_import_non_literal',
            from: nodeLoc(path.node, relPath),
            message: 'Dynamic import() with non-literal specifier.',
          });
          ctx.remoteFindings.push({
            kind: 'dynamic_import_unresolved',
            loc: nodeLoc(path.node, relPath),
            confidence: 'LOW',
            explanation:
              'Dynamic import() with a non-literal specifier; cannot determine target statically. Review manually.',
            snippet: truncate(sliceNode(path.node, source), 160),
          });
        }
      }

      // Worker / SharedWorker / importScripts
      if (t.isIdentifier(callee, { name: 'importScripts' })) {
        for (const a of path.node.arguments) {
          if (t.isStringLiteral(a) && /^https?:\/\//i.test(a.value)) {
            ctx.remoteFindings.push({
              kind: 'remote_worker',
              loc: nodeLoc(path.node, relPath),
              confidence: 'HIGH',
              explanation: 'importScripts() loads a remote URL into a worker context.',
              snippet: truncate(a.value, 160),
            });
          }
        }
      }

      // setTimeout("string", ...) / setInterval("string", ...)
      // are classic eval-equivalents — the runtime executes the string as
      // code. Tier rationale : a string literal first argument to
      // these timer APIs IS the execution sink; the literal IS the code.
      // No fetch dataflow needed — this is the same hazard as eval(),
      // just spelled differently. HIGH.
      if (
        t.isIdentifier(callee, { name: 'setTimeout' }) ||
        t.isIdentifier(callee, { name: 'setInterval' })
      ) {
        const a = path.node.arguments[0];
        if (a && t.isStringLiteral(a)) {
          ctx.remoteFindings.push({
            kind: 'setTimeout_string_eval',
            loc: nodeLoc(path.node, relPath),
            confidence: 'HIGH',
            explanation: `${callee.name}() called with a string first argument; the runtime evaluates the string as code (equivalent to eval). Chrome Web Store disallows executing remotely hosted code in MV3, and this pattern is also flagged by reviewers as risky regardless of source.`,
            snippet: truncate(sliceNode(path.node, source), 160),
          });
        }
      }

      // document.write(markup) where markup is a string
      // literal containing a remote <script src="https://...">.
      // Tier rationale : this is real but harder to prove — we only
      // see the static markup, not the runtime DOM behavior. Browsers DO
      // execute <script src> injected via document.write(), so the
      // hazard is real. We classify as MEDIUM because the static evidence
      // is "string contains pattern" rather than a full dataflow proof.
      if (
        t.isMemberExpression(callee) &&
        !callee.computed &&
        t.isIdentifier(callee.property, { name: 'write' }) &&
        t.isIdentifier(callee.object, { name: 'document' })
      ) {
        const a = path.node.arguments[0];
        if (a && t.isStringLiteral(a)) {
          const remoteScriptRe = /<script\b[^>]*\bsrc\s*=\s*["'](https?:\/\/[^"']+)["']/i;
          const m = remoteScriptRe.exec(a.value);
          if (m) {
            ctx.remoteFindings.push({
              kind: 'document_write_remote_script',
              loc: nodeLoc(path.node, relPath),
              confidence: 'MEDIUM',
              explanation: `document.write() injects a <script src="${m[1]}"> tag pointing to a remote URL. Browsers will execute the loaded script. Chrome Web Store disallows executing remotely hosted code in MV3.`,
              snippet: truncate(sliceNode(path.node, source), 200),
            });
          }
        }
      }
    },

    NewExpression(path) {
      const callee = path.node.callee;
      // new Function("...")
      if (t.isIdentifier(callee, { name: 'Function' })) {
        if (argsContainFetchCall(path.node.arguments)) {
          ctx.remoteFindings.push({
            kind: 'fetch_into_eval_shape',
            loc: nodeLoc(path.node, relPath),
            confidence: 'HIGH',
            explanation:
              'new Function(...) argument contains a fetch(...) call — code is read from the network and executed.',
            snippet: truncate(sliceNode(path.node, source), 200),
          });
        } else {
          // Tier rationale: same as the bare Function(...) case above. Only
          // a fetch dataflow into Function() warrants HIGH; URL-shaped string
          // literals are MEDIUM at most.
          ctx.remoteFindings.push({
            kind: 'function_constructor',
            loc: nodeLoc(path.node, relPath),
            confidence: 'MEDIUM',
            explanation: 'new Function(...) used to build code from a string.',
            snippet: truncate(sliceNode(path.node, source), 160),
          });
        }
      }
      // new Worker("http://...")
      if (
        t.isIdentifier(callee, { name: 'Worker' }) ||
        t.isIdentifier(callee, { name: 'SharedWorker' })
      ) {
        const a = path.node.arguments[0];
        if (a && t.isStringLiteral(a) && /^https?:\/\//i.test(a.value)) {
          ctx.remoteFindings.push({
            kind: 'remote_worker',
            loc: nodeLoc(path.node, relPath),
            confidence: 'HIGH',
            explanation: 'Worker constructed from a remote URL.',
            snippet: truncate(a.value, 160),
          });
        } else if (a && containsFetchCall(a as t.Node)) {
          // new Worker(URL.createObjectURL(new Blob([fetchedText])))
          // and similar shapes where the Worker source is constructed from
          // a fetch response. Tier rationale : full network-source-
          // to-execution-sink dataflow proof — fetch produces text, text
          // becomes a Blob, Blob becomes an object URL, Worker executes
          // that URL. Chrome Web Store hard-rejects this pattern. HIGH.
          ctx.remoteFindings.push({
            kind: 'fetch_into_eval_shape',
            loc: nodeLoc(path.node, relPath),
            confidence: 'HIGH',
            explanation:
              'Worker constructed from a value derived from fetch(...) (e.g. new Worker(URL.createObjectURL(new Blob([fetchedText])))). This is a known MV3 bypass for executing remotely hosted code.',
            snippet: truncate(sliceNode(path.node, source), 200),
          });
        }
      }

      // new WebSocket('wss://...') / new EventSource('https://...')
      // are network sinks; their first-arg URL contributes to observed scope.
      collectNetworkUrlLiteralFromNew(path.node, relPath, ctx.networkUrlLiterals, ctx.unresolved);
    },

    ImportDeclaration(path) {
      const spec = path.node.source.value;
      if (/^https?:\/\//i.test(spec)) {
        ctx.remoteFindings.push({
          kind: 'dynamic_import_remote_url',
          loc: nodeLoc(path.node, relPath),
          confidence: 'HIGH',
          explanation: 'Static import from a remote URL.',
          snippet: truncate(spec, 160),
        });
        return;
      }
      // Resolution + queueing happened in phase 1; here we only need to
      // record unresolvable local-looking imports so they appear in the
      // unresolved list (phase 1 did NOT record these — it just found no
      // file to queue).
      if (isLocalLookingSpecifier(spec)) {
        const resolved = resolveLocalImport(ctx.extensionRoot, relPath, spec);
        if (!resolved) {
          ctx.unresolved.push({
            reason: 'unresolved_path',
            from: nodeLoc(path.node, relPath),
            specifier: spec,
            message: 'Static import specifier could not be resolved to a local file.',
          });
        }
      } else {
        // regression coverage: ESM bare module specifier
        // (e.g., `import x from 'lodash'`). before bare-import notes these were silently
        // dropped. The analyzer does not implement node_modules
        // resolution; emit a LOW unresolved record so the import is
        // recorded honestly.
        ctx.unresolved.push({
          reason: 'bare_module_specifier_not_resolved',
          from: nodeLoc(path.node, relPath),
          specifier: spec,
          message: `import from '${spec}' is a bare module specifier; the analyzer does not resolve node_modules. The import is recorded but the module's chrome.* usage is NOT walked. To audit this dependency, inspect node_modules/${spec}/ manually.`,
        });
      }
    },
  });

  // regression coverage: remap every freshly-emitted finding
  // that originated in this file from its minified position to the
  // original source position via the file's TraceMap. Only runs when
  // the source map resolved; non-resolved partially-analyzed files
  // leave their findings at the minified position and the rules
  // engine caps tier at MEDIUM via partiallyAnalyzedFiles consumption.
  //
  // We mutate the loc field on already-pushed entries rather than
  // re-emitting; this keeps every emission site in the traversal
  // unaware of source-map mechanics. The trade-off is the slight
  // ergonomic oddity of mutation, but the alternative (passing a
  // remapper helper through every nodeLoc call) would touch dozens of
  // emission sites for the same effect.
  if (file.traceMap && file.mapDir !== null) {
    const tm = file.traceMap;
    const md = file.mapDir;
    for (let i = startApi; i < ctx.apiUsages.length; i++) {
      const u = ctx.apiUsages[i];
      if (u) u.loc = remapLoc(u.loc, tm, md, relPath);
    }
    for (let i = startRemote; i < ctx.remoteFindings.length; i++) {
      const f = ctx.remoteFindings[i];
      if (f) f.loc = remapLoc(f.loc, tm, md, relPath);
    }
    for (let i = startExec; i < ctx.executeScriptInjections.length; i++) {
      const e = ctx.executeScriptInjections[i];
      if (e) e.site = remapLoc(e.site, tm, md, relPath);
    }
    for (let i = startNet; i < ctx.networkUrlLiterals.length; i++) {
      const n = ctx.networkUrlLiterals[i];
      if (n) n.loc = remapLoc(n.loc, tm, md, relPath);
    }
    for (let i = startUnresolved; i < ctx.unresolved.length; i++) {
      const u = ctx.unresolved[i];
      if (u) u.from = remapLoc(u.from, tm, md, relPath);
    }
  }
}

/**
 * Read a member chain (e.g. `chrome.tabs.query`) and resolve the root
 * identifier through the alias map. Returns the full chrome path and the
 * derivation tier that produced it.
 *
 * Tier rationale:
 *   - Root identifier is literally `chrome` or `browser` → 'direct' (HIGH).
 *   - Root identifier is in aliasMap → use the alias's recorded derivation
 *     (today: 'local_alias' for in-file const, 'cross_module' for
 *     imported-from-another-file).
 *   - Otherwise: not a chrome reference → null.
 */
/**
 * Extract a network-URL literal from a CallExpression whose
 * callee is one of the recognized network sinks. Mutates `out`.
 *
 * Sinks recognized:
 *   fetch(url, ...)
 *   <anything>.fetch(url, ...)               — common globalThis.fetch / self.fetch
 *   <xhr>.open(method, url, ...)
 *   navigator.sendBeacon(url, ...)
 *   importScripts(url, ...)
 *
 * Honest non-detection: variable URLs and template literals with no
 * literal prefix produce no record. Template literals with a literal
 * prefix produce a NetworkUrlLiteral with `urlPrefix` set so the
 * host-scope rule can still pull a host out of the prefix.
 */
function collectNetworkUrlLiteral(
  node: t.CallExpression,
  relPath: string,
  out: NetworkUrlLiteral[],
  unresolved: UnresolvedReference[],
): void {
  const callee = node.callee;
  let mechanism: NetworkUrlLiteral['mechanism'] | null = null;
  let urlArgIndex = 0;

  if (t.isIdentifier(callee, { name: 'fetch' })) {
    mechanism = 'fetch';
  } else if (
    t.isMemberExpression(callee) &&
    !callee.computed &&
    t.isIdentifier(callee.property, { name: 'fetch' })
  ) {
    mechanism = 'fetch';
  } else if (
    t.isMemberExpression(callee) &&
    !callee.computed &&
    t.isIdentifier(callee.property, { name: 'open' })
  ) {
    // Heuristic for XHR.open: second argument is the URL. We don't try to
    // verify the receiver is an XHR instance — too many wrappers; the
    // mechanism field tells the caller this is a heuristic match.
    mechanism = 'xhr_open';
    urlArgIndex = 1;
  } else if (
    t.isMemberExpression(callee) &&
    !callee.computed &&
    t.isIdentifier(callee.property, { name: 'sendBeacon' }) &&
    t.isIdentifier(callee.object, { name: 'navigator' })
  ) {
    mechanism = 'send_beacon';
  } else if (t.isIdentifier(callee, { name: 'importScripts' })) {
    // Multi-arg importScripts: emit one record per literal URL arg;
    // emit an unresolved record per non-literal arg (regression coverage).
    for (const arg of node.arguments) {
      const lit = extractStringOrTemplatePrefix(arg);
      if (lit) {
        out.push({ loc: nodeLoc(node, relPath), mechanism: 'import_scripts', ...lit });
      } else if (arg) {
        emitDynamicNetworkUrlNote(unresolved, nodeLoc(node, relPath), 'importScripts', arg);
      }
    }
    return;
  }

  if (!mechanism) return;
  const arg = node.arguments[urlArgIndex];
  const lit = extractStringOrTemplatePrefix(arg);
  if (lit) {
    out.push({ loc: nodeLoc(node, relPath), mechanism, ...lit });
    return;
  }
  // regression coverage: fully-dynamic URL OR template-literal with no
  // usable literal prefix → emit a LOW unresolved note. Honest non-
  // detection: we can't use it for host-scope narrowing, but we DO
  // tell the user a network call exists at this site that they should
  // review by hand. Tier rationale : bare network call with no
  // statically inferrable host is LOW evidence — strictly informational.
  if (arg) {
    emitDynamicNetworkUrlNote(unresolved, nodeLoc(node, relPath), mechanism, arg);
  }
}

function collectNetworkUrlLiteralFromNew(
  node: t.NewExpression,
  relPath: string,
  out: NetworkUrlLiteral[],
  unresolved: UnresolvedReference[],
): void {
  const callee = node.callee;
  if (!t.isIdentifier(callee)) return;
  let mechanism: NetworkUrlLiteral['mechanism'] | null = null;
  if (callee.name === 'WebSocket') mechanism = 'websocket';
  else if (callee.name === 'EventSource') mechanism = 'eventsource';
  if (!mechanism) return;
  const arg = node.arguments[0];
  const lit = extractStringOrTemplatePrefix(arg);
  if (lit) {
    out.push({ loc: nodeLoc(node, relPath), mechanism, ...lit });
    return;
  }
  if (arg) {
    emitDynamicNetworkUrlNote(unresolved, nodeLoc(node, relPath), mechanism, arg);
  }
}

/**
 * regression coverage: emit a LOW-confidence UnresolvedReference for a
 * dynamic network URL. Captures the file:line of the call site, the
 * mechanism (fetch / xhr_open / etc), and (for template literals)
 * the static prefix even when there's no host in it — sometimes
 * `https://` alone is informative.
 */
function emitDynamicNetworkUrlNote(
  unresolved: UnresolvedReference[],
  from: SourceLocation,
  mechanism: string,
  arg: t.Expression | t.SpreadElement | t.ArgumentPlaceholder,
): void {
  let kind: 'variable' | 'concatenation' | 'template_no_host' | 'other' = 'other';
  let prefix: string | undefined;
  if (t.isIdentifier(arg)) kind = 'variable';
  else if (t.isBinaryExpression(arg) && arg.operator === '+') kind = 'concatenation';
  else if (t.isTemplateLiteral(arg)) {
    kind = 'template_no_host';
    prefix = arg.quasis[0]?.value.cooked ?? '';
  }
  const prefixSuffix = prefix ? ` (static prefix: "${prefix.slice(0, 60)}")` : '';
  unresolved.push({
    reason: 'dynamic_network_url_non_literal',
    from,
    specifier: prefix,
    message: `${mechanism}() call with a dynamic URL (${kind})${prefixSuffix}; cannot statically determine the host. The host-scope rule cannot use this site to justify host_permissions narrowing — review manually.`,
  });
}

/**
 * Return either { url } for a fully-literal string arg or
 * { urlPrefix } for a template-literal arg with a literal prefix that
 * contains a usable host (scheme + host). For template literals whose
 * literal prefix is just a scheme (e.g. `https://${host}/x`), returns
 * null so the caller emits a LOW unresolved note instead — a host-less
 * prefix isn't useful evidence for host-scope.
 */
function extractStringOrTemplatePrefix(
  arg: t.Expression | t.SpreadElement | t.ArgumentPlaceholder | undefined,
): { url: string } | { urlPrefix: string } | null {
  if (!arg) return null;
  if (t.isStringLiteral(arg)) return { url: arg.value };
  if (t.isTemplateLiteral(arg) && arg.quasis.length > 0) {
    const prefix = arg.quasis[0]?.value.cooked ?? '';
    // regression coverage: a usable urlPrefix needs a scheme AND a host.
    // `https://${host}/x` has only `https://` as static prefix — no
    // host extractable — so we deliberately return null here and let
    // the caller emit a LOW unresolved note. `https://api.example.com/${path}`
    // matches because the host is in the static prefix.
    if (prefix.length > 0 && /^[a-z]+:\/\/[^/?#$]+/i.test(prefix)) {
      return { urlPrefix: prefix };
    }
  }
  return null;
}

/**
 * Regression coverage: identify a call to
 * chrome.scripting.executeScript or the deprecated
 * chrome.tabs.executeScript and extract its statically resolvable
 * call shape.
 *
 * Returns null if `node` isn't an executeScript call. Returns an
 * ExecuteScriptInjection with the after executeScript schema cleanup shape:
 *   - `site` (renamed from `loc` in executeScript schema update) — the call site SourceLocation.
 *   - `origin: 'scripting' | 'tabs-legacy'` (kebab-case, executeScript schema update).
 *   - `target: { resolved: true, ... } | { resolved: false, reason: '...' }`
 *     — the discriminant field replaces the loose `target: null +
 *     top-level targetReason` from the before executeScript schema cleanup shape. Honest non-
 *     detection by contract still flows through `target.reason`.
 */
function matchExecuteScriptCall(
  path: NodePath<t.CallExpression>,
  source: string,
  relPath: string,
): ExecuteScriptInjection | null {
  const node = path.node;
  const callee = node.callee;
  if (!t.isMemberExpression(callee) || callee.computed) return null;
  if (!t.isIdentifier(callee.property)) return null;
  if (callee.property.name !== 'executeScript') return null;
  // Must be chrome.scripting.executeScript or chrome.tabs.executeScript
  // (legacy). Aliased / destructured roots are an honest non-detection.
  const obj = callee.object;
  if (!t.isMemberExpression(obj) || obj.computed) return null;
  if (!t.isIdentifier(obj.property)) return null;
  const ns = obj.property.name;
  const root = obj.object;
  if (!t.isIdentifier(root)) return null;
  if (root.name !== 'chrome' && root.name !== 'browser') return null;
  let origin: ExecuteScriptInjection['origin'];
  if (ns === 'scripting') origin = 'scripting';
  else if (ns === 'tabs') origin = 'tabs-legacy';
  else return null;

  const site = nodeLoc(node, relPath);
  const snippet = truncate(sliceNode(node, source), 200);

  // Modern API:    chrome.scripting.executeScript({ target, files | func, world })
  // Legacy API:    chrome.tabs.executeScript(tabId?, details, callback?)
  if (origin === 'scripting') {
    const arg = node.arguments[0];
    if (!arg || !t.isObjectExpression(arg)) {
      return {
        site,
        origin,
        target: { resolved: false, reason: 'first_arg_not_object_literal' },
        files: null,
        func: false,
        snippet,
      };
    }
    const props = readObjectExpressionProperties(arg);
    const resolvedTarget = props.target ? extractExecuteScriptTarget(props.target) : null;
    const files = props.files ? extractStringLiteralArray(props.files) : null;
    const func = props.func !== undefined || props.function !== undefined;
    const world = extractWorld(props.world);
    const target: ExecuteScriptInjection['target'] = resolvedTarget
      ? { resolved: true, ...resolvedTarget }
      : {
          resolved: false,
          reason: props.target ? 'target_not_object_literal' : 'no_target_property',
        };
    // regression coverage: if the target was not
    // statically reducible to a literal tabId (the usual runtime case),
    // walk up to see whether this call is inside the callback of a
    // statically analyzable chrome.tabs.query({url: LITERAL}, ...) —
    // and if so, contribute that URL pattern as observed scope.
    const contributedHostPattern = detectTabsQueryUrlContribution(path, target, props.target);
    return {
      site,
      origin,
      target,
      files,
      func,
      ...(world ? { world } : {}),
      snippet,
      ...(contributedHostPattern ? { contributedHostPattern } : {}),
    };
  }

  // Legacy chrome.tabs.executeScript(tabId?, details). The tabId, when
  // present, is the FIRST argument; details is the next. We support both
  // 1-arg and 2-arg forms. We don't decode every legacy detail field —
  // just record file / code presence so callers know what was injected.
  const args = node.arguments;
  let detailsArg: t.Expression | undefined;
  let tabId: number | undefined;
  if (args.length >= 2 && args[0] && args[1]) {
    if (t.isNumericLiteral(args[0])) tabId = args[0].value;
    detailsArg = t.isExpression(args[1]) ? args[1] : undefined;
  } else if (args.length === 1 && args[0]) {
    detailsArg = t.isExpression(args[0]) ? args[0] : undefined;
  }
  if (!detailsArg || !t.isObjectExpression(detailsArg)) {
    return {
      site,
      origin,
      target:
        tabId !== undefined
          ? { resolved: true, tabId }
          : {
              resolved: false,
              reason: detailsArg ? 'details_not_object_literal' : 'no_details_arg',
            },
      files: null,
      func: false,
      snippet,
    };
  }
  const props = readObjectExpressionProperties(detailsArg);
  // Legacy `file` is a single string; we normalize to an array.
  let files: string[] | null = null;
  if (props.file && t.isStringLiteral(props.file)) {
    files = [props.file.value];
  } else if (props.files) {
    files = extractStringLiteralArray(props.files);
  }
  return {
    site,
    origin,
    target:
      tabId !== undefined
        ? { resolved: true, tabId }
        : { resolved: false, reason: 'no_details_arg' },
    files,
    func: false, // legacy API has `code: string`, not `func`
    snippet,
  };
}

/**
 * regression coverage: detect whether an
 * executeScript call lives inside a surrounding
 * `chrome.tabs.query({ url: LITERAL }, cb)` callback (or `.then(cb)`
 * on a Promise-returning tabs.query) and, if so, return the URL
 * pattern literal to contribute to host-scope observed scope.
 *
 * Detection is deliberately local (same-callback only) — no
 * cross-function flow analysis. The three recognized shapes:
 *
 *   1. `chrome.tabs.query({url: LIT}, (tabs) => { chrome.scripting.executeScript(...) })`
 *   2. `chrome.tabs.query({url: LIT}, function(tabs){ chrome.scripting.executeScript(...) })`
 *   3. `chrome.tabs.query({url: LIT}).then((tabs) => chrome.scripting.executeScript(...))`
 *
 * Returns null when:
 *   - the enclosing function is not a direct callback of a matching
 *     query call (cross-function flow is not traced),
 *   - the query's url filter is missing, not a literal, or a template
 *     literal without a usable scheme+host prefix,
 *   - the executeScript target was resolved to a literal tabId (no
 *     runtime threading — nothing to contribute beyond what the
 *     literal tabId already implies, which is nothing for host
 *     scope).
 *
 * Returning null keeps the existing LOW-caveat path in host-scope.ts.
 */
function detectTabsQueryUrlContribution(
  path: NodePath<t.CallExpression>,
  target: ExecuteScriptInjection['target'],
  targetExpr: t.Expression | undefined,
): string | null {
  // Only contribute when the target is unresolved-tabId-ish: either
  // resolved=false (non-literal target) OR resolved=true without a
  // literal tabId (e.g. allFrames only). A literal numeric tabId means
  // the developer hard-coded a tab — no query to borrow a URL from.
  if (target.resolved && target.tabId !== undefined) return null;
  // Only trigger when the target expression actually references a
  // tabs variable — callers without a `tabId` field at all get no
  // contribution (no threading to borrow from).
  if (!targetExpr || !t.isObjectExpression(targetExpr)) return null;
  const targetProps = readObjectExpressionProperties(targetExpr);
  if (!targetProps.tabId) return null;

  const enclosingFn = path.findParent(
    (p) => p.isArrowFunctionExpression() || p.isFunctionExpression(),
  );
  if (!enclosingFn) return null;
  const parentCall = enclosingFn.parentPath;
  if (!parentCall || !parentCall.isCallExpression()) return null;
  const parentNode = parentCall.node;

  // Shape 1 / 2: chrome.tabs.query({url: LIT}, cb) — enclosing fn is
  // argument[1] of a direct chrome.tabs.query call.
  if (
    isChromeTabsQueryCallee(parentNode.callee) &&
    parentNode.arguments[1] === enclosingFn.node &&
    t.isObjectExpression(parentNode.arguments[0])
  ) {
    return extractUrlFilterPattern(parentNode.arguments[0] as t.ObjectExpression);
  }

  // Shape 3: chrome.tabs.query({url: LIT}).then(cb) — enclosing fn is
  // argument[0] of a `.then(...)` call whose callee.object is the
  // query.
  if (
    t.isMemberExpression(parentNode.callee) &&
    !parentNode.callee.computed &&
    t.isIdentifier(parentNode.callee.property, { name: 'then' }) &&
    parentNode.arguments[0] === enclosingFn.node
  ) {
    const receiver = parentNode.callee.object;
    if (
      t.isCallExpression(receiver) &&
      isChromeTabsQueryCallee(receiver.callee) &&
      t.isObjectExpression(receiver.arguments[0])
    ) {
      return extractUrlFilterPattern(receiver.arguments[0] as t.ObjectExpression);
    }
  }

  return null;
}

/** True if `callee` is a direct `chrome.tabs.query` / `browser.tabs.query` member chain. */
function isChromeTabsQueryCallee(callee: t.Node): boolean {
  if (!t.isMemberExpression(callee) || callee.computed) return false;
  if (!t.isIdentifier(callee.property, { name: 'query' })) return false;
  const obj = callee.object;
  if (!t.isMemberExpression(obj) || obj.computed) return false;
  if (!t.isIdentifier(obj.property, { name: 'tabs' })) return false;
  const root = obj.object;
  if (!t.isIdentifier(root)) return false;
  return root.name === 'chrome' || root.name === 'browser';
}

/**
 * Extract a URL filter pattern from a tabs.query argument. Accepts a
 * string literal or a template literal whose prefix includes a scheme
 * and host (e.g. `https://example.com/${path}` → `https://example.com/*`).
 * Returns null for missing / non-literal / host-less values.
 */
function extractUrlFilterPattern(arg: t.ObjectExpression): string | null {
  const props = readObjectExpressionProperties(arg);
  const urlExpr = props.url;
  if (!urlExpr) return null;
  if (t.isStringLiteral(urlExpr)) return urlExpr.value;
  if (t.isTemplateLiteral(urlExpr)) {
    const first = urlExpr.quasis[0]?.value.cooked ?? urlExpr.quasis[0]?.value.raw ?? '';
    const m = /^([a-z]+:\/\/[^/?#]+)/i.exec(first);
    if (m) return `${m[1]}/*`;
  }
  return null;
}

function readObjectExpressionProperties(obj: t.ObjectExpression): Record<string, t.Expression> {
  const out: Record<string, t.Expression> = {};
  for (const p of obj.properties) {
    if (
      t.isObjectProperty(p) &&
      !p.computed &&
      (t.isIdentifier(p.key) || t.isStringLiteral(p.key)) &&
      t.isExpression(p.value)
    ) {
      const key = t.isIdentifier(p.key) ? p.key.name : p.key.value;
      out[key] = p.value;
    }
  }
  return out;
}

function extractStringLiteralArray(node: t.Expression): string[] | null {
  if (!t.isArrayExpression(node)) return null;
  const out: string[] = [];
  for (const el of node.elements) {
    if (el && t.isStringLiteral(el)) out.push(el.value);
    else return null; // any non-literal element makes the whole list non-static
  }
  return out;
}

function extractNumberLiteralArray(node: t.Expression): number[] | null {
  if (!t.isArrayExpression(node)) return null;
  const out: number[] = [];
  for (const el of node.elements) {
    if (el && t.isNumericLiteral(el)) out.push(el.value);
    else return null;
  }
  return out;
}

/**
 * Extract the resolved fields of an executeScript target object. The
 * `resolved: true` discriminant is added by the caller so this helper
 * returns just the data-bearing fields. Returns null when the target
 * object literal has no statically-reducible fields — the caller then
 * emits `{ resolved: false, reason: 'target_not_object_literal' }`.
 */
function extractExecuteScriptTarget(
  node: t.Expression,
): Omit<ExecuteScriptTargetResolved, 'resolved'> | null {
  if (!t.isObjectExpression(node)) return null;
  const props = readObjectExpressionProperties(node);
  const out: Omit<ExecuteScriptTargetResolved, 'resolved'> = {};
  if (props.tabId && t.isNumericLiteral(props.tabId)) out.tabId = props.tabId.value;
  if (props.frameIds) {
    const arr = extractNumberLiteralArray(props.frameIds);
    if (arr) out.frameIds = arr;
  }
  if (props.documentIds) {
    const arr = extractStringLiteralArray(props.documentIds);
    if (arr) out.documentIds = arr;
  }
  if (props.allFrames && t.isBooleanLiteral(props.allFrames)) {
    out.allFrames = props.allFrames.value;
  }
  if (Object.keys(out).length === 0) return null;
  return out;
}

function extractWorld(node: t.Expression | undefined): 'MAIN' | 'ISOLATED' | undefined {
  if (!node || !t.isStringLiteral(node)) return undefined;
  if (node.value === 'MAIN' || node.value === 'ISOLATED') return node.value;
  return undefined;
}

function readMemberChainWithAliases(
  node: t.MemberExpression,
  aliasMap: AliasMap,
): {
  path: string[];
  derivation: ApiUsageDerivation;
  escapeForm?: ApiUsageEscapeForm;
} | null {
  const parts: string[] = [];
  let cur: t.Node = node;
  while (t.isMemberExpression(cur)) {
    if (cur.computed) return null;
    if (!t.isIdentifier(cur.property)) return null;
    parts.unshift(cur.property.name);
    cur = cur.object;
  }
  if (!t.isIdentifier(cur)) return null;
  const rootName = cur.name;
  if (rootName === 'chrome' || rootName === 'browser') {
    return { path: [rootName, ...parts], derivation: 'direct' };
  }
  const aliased = aliasMap.get(rootName);
  if (aliased) {
    return {
      path: [...aliased.path, ...parts],
      derivation: aliased.derivation,
      ...(aliased.escapeForm ? { escapeForm: aliased.escapeForm } : {}),
    };
  }
  return null;
}

/**
 * regression coverage: secondary chain resolver for dotted member
 * prefixes recorded as escape-scope aliases (`obj.api = chrome` →
 * `obj.api.tabs.query` emits chrome.tabs.query with
 * derivedFrom='escape_scope'). Only runs when identifier-based
 * resolution failed. Honest non-detection for computed / non-identifier
 * chains (same rule as readMemberChainWithAliases).
 */
function readMemberChainViaEscapeMember(
  node: t.MemberExpression,
  escapeMemberAliases: Map<string, { path: string[]; form: ApiUsageEscapeForm }>,
): { path: string[]; derivation: ApiUsageDerivation; escapeForm: ApiUsageEscapeForm } | null {
  if (escapeMemberAliases.size === 0) return null;
  const parts: string[] = [];
  let cur: t.Node = node;
  while (t.isMemberExpression(cur)) {
    if (cur.computed) return null;
    if (!t.isIdentifier(cur.property)) return null;
    parts.unshift(cur.property.name);
    cur = cur.object;
  }
  if (!t.isIdentifier(cur)) return null;
  const chain = [cur.name, ...parts];
  const m = matchEscapeMemberAlias(chain, escapeMemberAliases);
  if (!m) return null;
  // Splice: replace the matched prefix (chain.slice(0, m.matchedLen))
  // with the aliased chrome path, then append the tail.
  const tail = chain.slice(m.matchedLen);
  return { path: [...m.chromePath, ...tail], derivation: 'escape_scope', escapeForm: m.form };
}

function nodeLoc(node: t.Node, file: string): SourceLocation {
  const l = node.loc?.start;
  return l ? { file, line: l.line, column: l.column + 1 } : { file };
}

function sliceNode(node: t.Node, source: string): string {
  if (typeof node.start === 'number' && typeof node.end === 'number') {
    return source.slice(node.start, node.end);
  }
  return '';
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

/**
 * True if the first argument is a string literal that looks like a URL.
 * Used only to phrase eval()/Function() finding messages — NOT to elevate
 * confidence. See the tier-rationale comment at the eval/Function call sites
 * : URL-shaped first argument does not satisfy the static
 * data-flow link required for HIGH.
 */
function firstStringLiteralLooksLikeUrl(
  args: Array<t.Expression | t.SpreadElement | t.ArgumentPlaceholder>,
): boolean {
  const a = args[0];
  return Boolean(a && t.isStringLiteral(a) && /^https?:\/\//i.test(a.value));
}

/** True if any argument's subtree contains a fetch(...) call. */
function argsContainFetchCall(
  args: Array<t.Expression | t.SpreadElement | t.ArgumentPlaceholder>,
): boolean {
  for (const a of args) {
    if (containsFetchCall(a as t.Node)) return true;
  }
  return false;
}

/** Recursive AST walk looking for a CallExpression whose callee is fetch
 *  (Identifier 'fetch' or MemberExpression .fetch). Bails early on first hit. */
function containsFetchCall(node: t.Node | null | undefined): boolean {
  if (!node || typeof node !== 'object' || typeof (node as t.Node).type !== 'string') return false;

  if (t.isCallExpression(node)) {
    const c = node.callee;
    if (t.isIdentifier(c, { name: 'fetch' })) return true;
    if (t.isMemberExpression(c) && !c.computed && t.isIdentifier(c.property, { name: 'fetch' })) {
      return true;
    }
  }

  const keys = (t.VISITOR_KEYS as Record<string, readonly string[]>)[node.type] ?? [];
  for (const k of keys) {
    const v = (node as unknown as Record<string, unknown>)[k];
    if (Array.isArray(v)) {
      for (const item of v) {
        if (containsFetchCall(item as t.Node)) return true;
      }
    } else if (v && typeof v === 'object') {
      if (containsFetchCall(v as t.Node)) return true;
    }
  }
  return false;
}

/** True if `arg` looks like an eval/Function reference in callback position:
 *  - direct Identifier 'eval' or 'Function'
 *  - ArrowFunction / FunctionExpression whose body calls eval / Function /
 *    new Function (in any nested location). */
function isEvalLikeReference(
  arg: t.Expression | t.SpreadElement | t.ArgumentPlaceholder | undefined,
): boolean {
  if (!arg) return false;
  if (t.isIdentifier(arg, { name: 'eval' })) return true;
  if (t.isIdentifier(arg, { name: 'Function' })) return true;
  if (t.isArrowFunctionExpression(arg) || t.isFunctionExpression(arg)) {
    return functionBodyCallsEvalOrFunction(arg.body);
  }
  return false;
}

function functionBodyCallsEvalOrFunction(body: t.Node | null | undefined): boolean {
  if (!body) return false;
  let found = false;
  const visit = (n: t.Node | null | undefined): void => {
    if (found || !n || typeof n !== 'object' || typeof (n as t.Node).type !== 'string') return;
    if (t.isCallExpression(n)) {
      if (t.isIdentifier(n.callee, { name: 'eval' })) {
        found = true;
        return;
      }
      if (t.isIdentifier(n.callee, { name: 'Function' })) {
        found = true;
        return;
      }
    }
    if (t.isNewExpression(n) && t.isIdentifier(n.callee, { name: 'Function' })) {
      found = true;
      return;
    }
    const keys = (t.VISITOR_KEYS as Record<string, readonly string[]>)[n.type] ?? [];
    for (const k of keys) {
      const v = (n as unknown as Record<string, unknown>)[k];
      if (Array.isArray(v)) {
        for (const item of v) visit(item as t.Node);
      } else if (v && typeof v === 'object') {
        visit(v as t.Node);
      }
    }
  };
  visit(body);
  return found;
}

/** Walk the receiver chain leftward (`.then(eval)` →  the .then's object) to
 *  see if any CallExpression is a fetch(...) call. */
function receiverChainContainsFetch(node: t.Node | null | undefined): boolean {
  let cur: t.Node | null | undefined = node;
  // Cap iterations to keep this O(chain depth) without recursion blow-ups.
  for (let i = 0; i < 32 && cur; i++) {
    if (t.isCallExpression(cur)) {
      const c = cur.callee;
      if (t.isIdentifier(c, { name: 'fetch' })) return true;
      if (t.isMemberExpression(c) && !c.computed && t.isIdentifier(c.property, { name: 'fetch' })) {
        return true;
      }
      // CallExpression whose callee is a MemberExpression (e.g. <recv>.then())
      // — walk into the receiver of that callee.
      if (t.isMemberExpression(c)) {
        cur = c.object;
        continue;
      }
      // Some other shape; stop.
      return false;
    }
    if (t.isMemberExpression(cur)) {
      cur = cur.object;
      continue;
    }
    if (t.isAwaitExpression(cur)) {
      cur = cur.argument;
      continue;
    }
    if (t.isParenthesizedExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    return false;
  }
  return false;
}

function resolveLocalImport(
  extensionRoot: string,
  fromRel: string,
  specifier: string,
): string | null {
  if (!isLocalLookingSpecifier(specifier)) return null;
  const fromDir = dirname(fromRel);
  const base = isAbsolute(specifier)
    ? join(extensionRoot, specifier)
    : join(extensionRoot, fromDir, specifier);

  const candidates: string[] = [];
  const ext = extname(base);
  if (ext && JS_EXTS.includes(ext)) {
    candidates.push(base);
  } else {
    for (const e of JS_EXTS) candidates.push(base + e);
    for (const e of JS_EXTS) candidates.push(join(base, `index${e}`));
  }

  for (const c of candidates) {
    try {
      const st = statSync(c);
      if (st.isFile()) {
        const rel = relative(extensionRoot, c).replace(/\\/g, '/');
        // Guard against path escape
        if (rel.startsWith('..')) return null;
        return rel;
      }
    } catch {
      // not found, keep going
    }
  }
  return null;
}

function isLocalLookingSpecifier(spec: string): boolean {
  return spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/');
}

function pickParserOptions(relPath: string): ParserOptions {
  const ext = extname(relPath).toLowerCase();
  const isTs = ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts';
  const isJsx = ext === '.jsx' || ext === '.tsx';
  return {
    sourceType: 'module',
    allowReturnOutsideFunction: true,
    allowAwaitOutsideFunction: true,
    allowImportExportEverywhere: true,
    errorRecovery: true,
    plugins: [
      isTs ? 'typescript' : 'jsx',
      ...(isJsx && !isTs ? ['jsx' as const] : []),
      ...(isTs && isJsx ? ['jsx' as const] : []),
      'classProperties',
      'classPrivateProperties',
      'classPrivateMethods',
      'importAttributes',
      'importMeta',
      'topLevelAwait',
      'optionalChaining',
      'nullishCoalescingOperator',
      'dynamicImport',
    ] as ParserOptions['plugins'],
  };
}

/**
 * Result of inspecting a minified file's source-map situation.
 * regression coverage.
 */
interface MinifiedAnalysis {
  partial: PartiallyAnalyzedFile;
  /** Loaded map for source_map_resolved; used by emitFromFile to remap. */
  traceMap: TraceMap | null;
  /** Directory the map lives in (extension-root-relative); needed to resolve sources. */
  mapDir: string | null;
}

/**
 * regression coverage: classify a minified file's source-map
 * situation AND, when the map resolves to disk-present sources, load it
 * via @jridgewell/trace-mapping so emitFromFile can remap each finding's
 * loc back to the original source position.
 *
 * Resolution semantics:
 *   - No `//# sourceMappingURL=` comment → 'minified_no_source_map'.
 *   - `data:` URL map → parse the embedded base64 / URL-decoded JSON.
 *     If valid, 'source_map_resolved' with sourceMapPath='<inline>'
 *     and resolvedSources from the map's own `sources` array (these
 *     don't need to be on disk; sourcesContent typically embeds them).
 *   - File-path map → resolve relative to the .js file's directory,
 *     stat the file, read JSON. JSON parse failure → 'source_map_invalid'.
 *     Map construction failure → 'source_map_invalid'.
 *   - File-path map present and parses but ALL referenced sources are
 *     missing on disk → 'source_map_invalid' (the map can't be used for
 *     remapping in any meaningful way).
 *   - Otherwise → 'source_map_resolved' with the on-disk resolved
 *     sources listed.
 *
 * Tier rationale : a resolved map produces full-confidence
 * remapped positions, so findings from this file are NOT capped. A
 * non-resolved minified file is honestly partially analyzed — the
 * parser still walks it (errorRecovery=true), and the rules engine
 * caps any tier touching that evidence at MEDIUM.
 */
function analyzeMinifiedFile(
  extensionRoot: string,
  relPath: string,
  source: string,
): MinifiedAnalysis {
  // Match the LAST `//# sourceMappingURL=...` (browsers/tools also use the
  // last one when multiple are present).
  const re = /(?:\/\/[#@] sourceMappingURL=)([^\s'"]+)/g;
  let match: RegExpExecArray | null;
  let last: string | null = null;
  while ((match = re.exec(source)) !== null) {
    last = match[1] ?? null;
  }
  if (!last) {
    return {
      partial: { path: relPath, reason: 'minified_no_source_map' },
      traceMap: null,
      mapDir: null,
    };
  }

  // Inline data: URL map. Decode and parse.
  if (last.startsWith('data:')) {
    const inline = decodeInlineSourceMap(last);
    if (!inline) {
      return {
        partial: { path: relPath, reason: 'source_map_invalid', sourceMapPath: '<inline>' },
        traceMap: null,
        mapDir: null,
      };
    }
    let traceMap: TraceMap;
    try {
      traceMap = new TraceMap(inline);
    } catch {
      return {
        partial: { path: relPath, reason: 'source_map_invalid', sourceMapPath: '<inline>' },
        traceMap: null,
        mapDir: null,
      };
    }
    // Inline maps typically embed sourcesContent; we surface the source
    // names declared in the map verbatim. Treat as resolved if the map
    // declares at least one source.
    const sources = traceMap.sources.filter((s): s is string => typeof s === 'string');
    return {
      partial: {
        path: relPath,
        reason: sources.length > 0 ? 'source_map_resolved' : 'source_map_invalid',
        sourceMapPath: '<inline>',
        ...(sources.length > 0 ? { resolvedSources: sources } : {}),
      },
      traceMap: sources.length > 0 ? traceMap : null,
      mapDir: dirname(relPath),
    };
  }

  // File-path map. Resolve, stat, read, parse.
  const fromDir = dirname(relPath);
  const mapRelPath = normalize(join(fromDir, last)).replace(/\\/g, '/');
  const mapAbs = join(extensionRoot, mapRelPath);
  try {
    const st = statSync(mapAbs);
    if (!st.isFile()) {
      return {
        partial: { path: relPath, reason: 'source_map_missing', sourceMapPath: mapRelPath },
        traceMap: null,
        mapDir: null,
      };
    }
  } catch {
    return {
      partial: { path: relPath, reason: 'source_map_missing', sourceMapPath: mapRelPath },
      traceMap: null,
      mapDir: null,
    };
  }
  let raw: string;
  try {
    raw = readFileSync(mapAbs, 'utf8');
  } catch {
    return {
      partial: { path: relPath, reason: 'source_map_missing', sourceMapPath: mapRelPath },
      traceMap: null,
      mapDir: null,
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return {
      partial: { path: relPath, reason: 'source_map_invalid', sourceMapPath: mapRelPath },
      traceMap: null,
      mapDir: null,
    };
  }
  let traceMap: TraceMap;
  try {
    // TraceMap's constructor accepts a SourceMapInput (object or string).
    // We pass the parsed JSON directly; the type is loose but the
    // runtime check inside trace-mapping handles validation.
    traceMap = new TraceMap(json as ConstructorParameters<typeof TraceMap>[0]);
  } catch {
    return {
      partial: { path: relPath, reason: 'source_map_invalid', sourceMapPath: mapRelPath },
      traceMap: null,
      mapDir: null,
    };
  }
  // Resolve every source the map declares against the map's directory
  // and check it on disk. If NONE resolve, the map can't be used.
  const mapDir = dirname(mapRelPath);
  const resolvedSources: string[] = [];
  for (const src of traceMap.sources) {
    if (!src) continue;
    const resolved = resolveSourceMapSource(extensionRoot, mapDir, src);
    if (resolved) resolvedSources.push(resolved);
  }
  if (resolvedSources.length === 0) {
    return {
      partial: { path: relPath, reason: 'source_map_invalid', sourceMapPath: mapRelPath },
      traceMap: null,
      mapDir: null,
    };
  }
  return {
    partial: {
      path: relPath,
      reason: 'source_map_resolved',
      sourceMapPath: mapRelPath,
      resolvedSources,
    },
    traceMap,
    mapDir,
  };
}

function decodeInlineSourceMap(dataUrl: string): string | null {
  // Format: data:application/json[;charset=utf-8][;base64],<payload>
  const m = /^data:([^,]*),(.*)$/s.exec(dataUrl);
  if (!m) return null;
  const meta = m[1] ?? '';
  const payload = m[2] ?? '';
  try {
    if (/(^|;)base64(;|$)/.test(meta)) {
      return Buffer.from(payload, 'base64').toString('utf8');
    }
    return decodeURIComponent(payload);
  } catch {
    return null;
  }
}

/**
 * Resolve a source-map `sources[]` entry against the map's directory,
 * stripping common bundler URL schemes. Returns the
 * extension-root-relative path if the file exists on disk; null if it
 * can't be located. regression coverage.
 */
function resolveSourceMapSource(
  extensionRoot: string,
  mapDir: string,
  source: string,
): string | null {
  let s = source;
  // Strip common bundler URL schemes; webpack's virtual sources can't
  // be resolved to disk.
  if (s.startsWith('webpack-internal:///') || s.startsWith('webpack-eval://')) return null;
  if (s.startsWith('webpack:///')) s = s.slice('webpack:///'.length);
  else if (s.startsWith('webpack://')) s = s.slice('webpack://'.length);
  if (s.startsWith('rollup://')) s = s.slice('rollup://'.length);
  // file:// URLs aren't going to resolve relative to extension root; skip.
  if (s.startsWith('file://')) return null;
  const candidate = normalize(join(mapDir, s)).replace(/\\/g, '/');
  if (candidate.startsWith('..')) return null;
  try {
    const st = statSync(join(extensionRoot, candidate));
    if (st.isFile()) return candidate;
  } catch {
    /* not on disk */
  }
  return null;
}

/** Per-PartiallyAnalyzedFile-reason explanation message used in the
 *  unresolved-references list. regression coverage. */
function messageForMinifiedReason(partial: PartiallyAnalyzedFile): string {
  switch (partial.reason) {
    case 'source_map_resolved':
      return `File appears minified/bundled. A source map (${partial.sourceMapPath}) is present and valid; findings from this file are remapped to original sources (${partial.resolvedSources?.join(', ') ?? ''}).`;
    case 'source_map_missing':
      return `File appears minified/bundled and references a source map (${partial.sourceMapPath}), but the map file is not present on disk. Cannot remap; findings from this file are tier-capped at MEDIUM by the rules engine.`;
    case 'source_map_invalid':
      return `File appears minified/bundled and references a source map (${partial.sourceMapPath}), but the map is invalid or its sources are not present on disk. Cannot remap; findings from this file are tier-capped at MEDIUM by the rules engine.`;
    case 'minified_no_source_map':
      return 'File appears minified/bundled (very long lines) and ships no source map. Findings from this file are tier-capped at MEDIUM by the rules engine.';
  }
}

/**
 * regression coverage: remap a SourceLocation that originated in a minified
 * file to its original source position via the file's TraceMap. Returns
 * the original loc unchanged if no mapping exists for that position
 * (some emitted positions in transformed code have no original — e.g.
 * synthesized names).
 *
 * Tier rationale : when remapping succeeds, the finding carries an
 * original-source position and is treated as full-confidence (not
 * MEDIUM-capped). When no mapping exists, the finding stays at the
 * minified position; the rules engine still caps it at MEDIUM via
 * partiallyAnalyzedFiles consumption (the file is partially analyzed
 * even though the map resolved — individual positions may not have
 * mappings).
 */
function remapLoc(
  loc: SourceLocation,
  traceMap: TraceMap,
  mapDir: string,
  minifiedRelPath: string,
): SourceLocation {
  if (loc.file !== minifiedRelPath) return loc;
  if (loc.line === undefined) return loc;
  // trace-mapping uses 0-based columns; our SourceLocation uses 1-based.
  const col = loc.column !== undefined ? loc.column - 1 : 0;
  const orig = originalPositionFor(traceMap, { line: loc.line, column: col });
  if (!orig.source || orig.line === null || orig.line === undefined) return loc;
  // Resolve the source against the map directory + extension root.
  const resolvedRel = normalize(join(mapDir, orig.source)).replace(/\\/g, '/');
  return {
    file: resolvedRel,
    line: orig.line,
    column: (orig.column ?? 0) + 1,
  };
}

function looksMinified(source: string): boolean {
  // A single line longer than 2000 chars is a strong minification signal.
  const lines = source.split('\n');
  for (const line of lines) {
    if (line.length > 2000) return true;
  }
  return false;
}

function normalizeRelative(p: string): string {
  let s = normalize(p).replace(/\\/g, '/');
  while (s.startsWith('/')) s = s.slice(1);
  return s;
}
