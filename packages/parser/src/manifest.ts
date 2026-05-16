import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  AnalysisNote,
  DeclaredContentScript,
  DeclaredString,
  ManifestAnalysis,
  SourceLocation,
} from '@chrome-review/types';

/**
 * Parse a manifest.json from an extension root. Tracks source locations by
 * running a second, line-aware scan over the raw text — good enough for
 * user-facing "declared in manifest.json:NN" output without pulling in a
 * full JSON-AST library.
 */
export function parseManifest(extensionRoot: string): ManifestAnalysis {
  const manifestPath = join(extensionRoot, 'manifest.json');
  const raw = readFileSync(manifestPath, 'utf8');

  let json: Record<string, unknown>;
  try {
    json = JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`manifest.json is not valid JSON: ${message}`);
  }

  const notes: AnalysisNote[] = [];
  const lineIndex = buildLineIndex(raw);

  const manifestVersion = typeof json.manifest_version === 'number' ? json.manifest_version : null;
  if (manifestVersion !== 3) {
    notes.push({
      level: 'warn',
      message: `manifest_version is ${manifestVersion ?? 'missing'}; analyzer targets MV3. Results may be partial.`,
      loc: locateKey(raw, lineIndex, 'manifest_version') ?? { file: 'manifest.json' },
    });
  }

  const permissions = collectStringArray(raw, lineIndex, json, 'permissions');
  const optionalPermissions = collectStringArray(raw, lineIndex, json, 'optional_permissions');
  const hostPermissions = collectStringArray(raw, lineIndex, json, 'host_permissions');
  const optionalHostPermissions = collectStringArray(
    raw,
    lineIndex,
    json,
    'optional_host_permissions',
  );

  const backgroundServiceWorker = extractBackground(raw, lineIndex, json, notes);
  const contentScripts = extractContentScripts(raw, lineIndex, json, notes);
  const actionPopupHtml = extractActionPopup(raw, lineIndex, json);
  const optionsHtml = extractOptionsHtml(raw, lineIndex, json);
  const sidePanelHtml = extractSidePanel(raw, lineIndex, json);
  const webAccessibleResources = extractWebAccessibleResources(raw, lineIndex, json, notes);
  const declarativeNetRequestRuleResources = extractDnrRuleResources(raw, lineIndex, json);

  const csp = json.content_security_policy as string | Record<string, string> | undefined;

  return {
    manifestPath,
    raw: json,
    manifestVersion,
    name: typeof json.name === 'string' ? json.name : undefined,
    version: typeof json.version === 'string' ? json.version : undefined,
    permissions,
    optionalPermissions,
    hostPermissions,
    optionalHostPermissions,
    contentSecurityPolicy: csp,
    backgroundServiceWorker,
    contentScripts,
    actionPopupHtml,
    optionsHtml,
    ...(sidePanelHtml ? { sidePanelHtml } : {}),
    webAccessibleResources,
    declarativeNetRequestRuleResources,
    notes,
  };
}

/** Pre-compute line offsets so we can map char indices to 1-based line numbers. */
function buildLineIndex(source: string): number[] {
  const offsets = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') offsets.push(i + 1);
  }
  return offsets;
}

function offsetToLoc(lineIndex: number[], offset: number): SourceLocation {
  // Binary search
  let lo = 0;
  let hi = lineIndex.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    const val = lineIndex[mid];
    if (val !== undefined && val <= offset) lo = mid;
    else hi = mid - 1;
  }
  const lineStart = lineIndex[lo] ?? 0;
  return { file: 'manifest.json', line: lo + 1, column: offset - lineStart + 1 };
}

/**
 * Find the first occurrence of a top-level key in the manifest. This is a
 * deliberate approximation — for nested duplicates we pick the first hit. We
 * also try to be robust against the key appearing inside a string value by
 * insisting on a "key": shape.
 */
function locateKey(
  source: string,
  lineIndex: number[],
  key: string,
  fromOffset = 0,
): SourceLocation | undefined {
  const pattern = new RegExp(`"${escapeRegex(key)}"\\s*:`);
  const slice = source.slice(fromOffset);
  const match = pattern.exec(slice);
  if (!match) return undefined;
  return offsetToLoc(lineIndex, fromOffset + match.index);
}

function locateStringValue(
  source: string,
  lineIndex: number[],
  value: string,
  fromOffset = 0,
): SourceLocation | undefined {
  const pattern = new RegExp(`"${escapeRegex(value)}"`);
  const slice = source.slice(fromOffset);
  const match = pattern.exec(slice);
  if (!match) return undefined;
  return offsetToLoc(lineIndex, fromOffset + match.index);
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectStringArray(
  source: string,
  lineIndex: number[],
  json: Record<string, unknown>,
  key: string,
): DeclaredString[] {
  const value = json[key];
  if (!Array.isArray(value)) return [];
  const keyLoc = locateKey(source, lineIndex, key);
  const fromOffset = keyLoc?.line ? (lineIndex[keyLoc.line - 1] ?? 0) : 0;
  const out: DeclaredString[] = [];
  let cursor = fromOffset;
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const loc = locateStringValue(source, lineIndex, item, cursor) ?? {
      file: 'manifest.json',
    };
    out.push({ value: item, loc });
    if (loc.line) {
      const lineStart = lineIndex[loc.line - 1] ?? 0;
      cursor = lineStart + (loc.column ?? 1) + item.length;
    }
  }
  return out;
}

function extractBackground(
  source: string,
  lineIndex: number[],
  json: Record<string, unknown>,
  notes: AnalysisNote[],
): DeclaredString | undefined {
  const bg = json.background as Record<string, unknown> | undefined;
  if (!bg || typeof bg !== 'object') return undefined;
  const sw = bg.service_worker;
  if (typeof sw !== 'string') {
    if ('scripts' in bg) {
      notes.push({
        level: 'warn',
        message:
          'background.scripts is MV2-style; MV3 expects background.service_worker. Treating first script as entry if present.',
        loc: locateKey(source, lineIndex, 'background') ?? { file: 'manifest.json' },
      });
      const scripts = bg.scripts;
      if (Array.isArray(scripts) && typeof scripts[0] === 'string') {
        return {
          value: scripts[0],
          loc: locateStringValue(source, lineIndex, scripts[0]) ?? { file: 'manifest.json' },
        };
      }
    }
    return undefined;
  }
  return {
    value: sw,
    loc: locateStringValue(source, lineIndex, sw) ?? { file: 'manifest.json' },
  };
}

function extractContentScripts(
  source: string,
  lineIndex: number[],
  json: Record<string, unknown>,
  notes: AnalysisNote[],
): DeclaredContentScript[] {
  const cs = json.content_scripts;
  if (!Array.isArray(cs)) return [];
  const keyLoc = locateKey(source, lineIndex, 'content_scripts');
  const out: DeclaredContentScript[] = [];
  for (const entry of cs) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const matches = Array.isArray(e.matches)
      ? e.matches.filter((x): x is string => typeof x === 'string')
      : [];
    const jsRaw = Array.isArray(e.js) ? e.js.filter((x): x is string => typeof x === 'string') : [];
    const cssRaw = Array.isArray(e.css)
      ? e.css.filter((x): x is string => typeof x === 'string')
      : [];
    const runAt = typeof e.run_at === 'string' ? e.run_at : undefined;
    const firstJs = jsRaw[0];
    const loc = (firstJs && locateStringValue(source, lineIndex, firstJs)) ||
      keyLoc || { file: 'manifest.json' };
    out.push({
      matches,
      js: jsRaw.map((v) => ({
        value: v,
        loc: locateStringValue(source, lineIndex, v) ?? { file: 'manifest.json' },
      })),
      css: cssRaw.map((v) => ({
        value: v,
        loc: locateStringValue(source, lineIndex, v) ?? { file: 'manifest.json' },
      })),
      runAt,
      loc,
    });
    if (matches.length === 0) {
      notes.push({
        level: 'warn',
        message: 'content_scripts entry has no "matches" array; skipping match analysis for it.',
        loc,
      });
    }
  }
  return out;
}

function extractActionPopup(
  source: string,
  lineIndex: number[],
  json: Record<string, unknown>,
): DeclaredString | undefined {
  const action = json.action as Record<string, unknown> | undefined;
  if (!action || typeof action !== 'object') return undefined;
  const popup = action.default_popup;
  if (typeof popup !== 'string') return undefined;
  return {
    value: popup,
    loc: locateStringValue(source, lineIndex, popup) ?? { file: 'manifest.json' },
  };
}

function extractOptionsHtml(
  source: string,
  lineIndex: number[],
  json: Record<string, unknown>,
): DeclaredString | undefined {
  if (typeof json.options_page === 'string') {
    return {
      value: json.options_page,
      loc: locateStringValue(source, lineIndex, json.options_page) ?? { file: 'manifest.json' },
    };
  }
  const ou = json.options_ui as Record<string, unknown> | undefined;
  if (ou && typeof ou === 'object' && typeof ou.page === 'string') {
    return {
      value: ou.page,
      loc: locateStringValue(source, lineIndex, ou.page) ?? { file: 'manifest.json' },
    };
  }
  return undefined;
}

/**
 * side-panel support: extract `side_panel.default_path`.
 * Mirrors extractActionPopup / extractOptionsHtml exactly — a
 * manifest-declared HTML path gets surfaced as a DeclaredString with
 * a source-mapped loc; the entry-point resolver turns it into a
 * side_panel_html entry, and the existing HTML walker turns its
 * <script src> references into actual script entry points.
 */
function extractSidePanel(
  source: string,
  lineIndex: number[],
  json: Record<string, unknown>,
): DeclaredString | undefined {
  const sp = json.side_panel as Record<string, unknown> | undefined;
  if (!sp || typeof sp !== 'object') return undefined;
  const path = sp.default_path;
  if (typeof path !== 'string') return undefined;
  return {
    value: path,
    loc: locateStringValue(source, lineIndex, path) ?? { file: 'manifest.json' },
  };
}

function extractDnrRuleResources(
  source: string,
  lineIndex: number[],
  json: Record<string, unknown>,
): DeclaredString[] {
  const dnr = json.declarative_net_request as Record<string, unknown> | undefined;
  if (!dnr || typeof dnr !== 'object') return [];
  const rr = dnr.rule_resources;
  if (!Array.isArray(rr)) return [];
  const out: DeclaredString[] = [];
  for (const entry of rr) {
    if (!entry || typeof entry !== 'object') continue;
    const path = (entry as Record<string, unknown>).path;
    if (typeof path !== 'string') continue;
    out.push({
      value: path,
      loc: locateStringValue(source, lineIndex, path) ?? { file: 'manifest.json' },
    });
  }
  return out;
}

function extractWebAccessibleResources(
  source: string,
  lineIndex: number[],
  json: Record<string, unknown>,
  notes: AnalysisNote[],
): DeclaredString[] {
  const war = json.web_accessible_resources;
  if (!Array.isArray(war)) return [];
  const out: DeclaredString[] = [];
  for (const entry of war) {
    if (!entry || typeof entry !== 'object') {
      notes.push({
        level: 'warn',
        message: 'web_accessible_resources entry is not an object; skipped.',
      });
      continue;
    }
    const resources = (entry as Record<string, unknown>).resources;
    if (!Array.isArray(resources)) continue;
    for (const r of resources) {
      if (typeof r !== 'string') continue;
      out.push({
        value: r,
        loc: locateStringValue(source, lineIndex, r) ?? { file: 'manifest.json' },
      });
    }
  }
  return out;
}
