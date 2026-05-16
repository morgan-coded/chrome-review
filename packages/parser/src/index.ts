import { extname } from 'node:path';
import type {
  ApiUsage,
  EntryPoint,
  ParserReport,
  RemoteCodeFinding,
  UnresolvedReference,
} from '@chrome-review/types';
import { parseManifest } from './manifest.js';
import { resolveManifestEntryPoints } from './entry-points.js';
import { scanHtmlForScripts } from './html.js';
import { walkFromEntryPoints } from './ast-walker.js';
import { summarizeDnrRuleSets } from './dnr.js';

export { parseManifest } from './manifest.js';
export { resolveManifestEntryPoints } from './entry-points.js';
export { scanHtmlForScripts } from './html.js';
export { walkFromEntryPoints } from './ast-walker.js';
export { summarizeDnrRuleSets } from './dnr.js';

export interface ExtensionAnalysisExtras {
  /** Remote-code findings that came out of HTML and AST walk — the rules package
   *  will dedupe / score these alongside its own rules. */
  preliminaryRemoteFindings: RemoteCodeFinding[];
}

/**
 * Run the full parser pipeline against an unpacked extension directory.
 * Does not execute extension code. Surfaces uncertainty instead of guessing.
 */
export function analyzeExtensionDir(extensionRoot: string): {
  report: ParserReport;
  extras: ExtensionAnalysisExtras;
} {
  const manifest = parseManifest(extensionRoot);

  const { entryPoints, unresolved: unresolvedFromManifest } = resolveManifestEntryPoints(
    extensionRoot,
    manifest,
  );

  const htmlFiles: string[] = [];
  const htmlRemoteFindings: RemoteCodeFinding[] = [];
  const scriptEntryPoints: EntryPoint[] = [];

  for (const ep of entryPoints) {
    // side-panel support: side_panel_html walks the same
    // pipeline as popup / options. Scripts inside the side-panel HTML
    // surface as imported_module entry points (same kind we use for
    // options-page scripts).
    if (ep.kind === 'popup_html' || ep.kind === 'options_html' || ep.kind === 'side_panel_html') {
      htmlFiles.push(ep.file);
      try {
        const scan = scanHtmlForScripts(extensionRoot, ep.file);
        for (const s of scan.localScripts) {
          scriptEntryPoints.push({
            ...s,
            kind: ep.kind === 'popup_html' ? 'action_popup_script' : 'imported_module',
          });
        }
        htmlRemoteFindings.push(...scan.remoteScripts);
      } catch (err) {
        // HTML declared but unreadable. Record it.
        unresolvedFromManifest.push({
          reason: 'file_missing',
          from: ep.declaredAt ?? { file: 'manifest.json' },
          specifier: ep.file,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  const allScriptEntries: EntryPoint[] = [
    ...entryPoints.filter((e) => isScriptKind(e.kind)),
    ...scriptEntryPoints,
  ];

  const walk = walkFromEntryPoints(
    extensionRoot,
    allScriptEntries.map((e) => e.file).filter((f) => looksLikeScript(f)),
  );

  const apiUsages: ApiUsage[] = walk.apiUsages;
  const unresolved: UnresolvedReference[] = [...unresolvedFromManifest, ...walk.unresolved];

  const allEntryPoints: EntryPoint[] = [...entryPoints, ...scriptEntryPoints];
  const dnrRuleSets = summarizeDnrRuleSets(extensionRoot, manifest);

  const report: ParserReport = {
    extensionRoot,
    manifest,
    entryPoints: allEntryPoints,
    apiUsages,
    unresolved,
    scannedFiles: walk.scannedFiles,
    unparseableFiles: walk.unparseableFiles,
    htmlFiles,
    dnrRuleSets,
    executeScriptInjections: walk.executeScriptInjections,
    networkUrlLiterals: walk.networkUrlLiterals,
    partiallyAnalyzedFiles: walk.partiallyAnalyzedFiles,
    notes: [...manifest.notes],
  };

  return {
    report,
    extras: {
      preliminaryRemoteFindings: [...htmlRemoteFindings, ...walk.remoteFindings],
    },
  };
}

function isScriptKind(kind: EntryPoint['kind']): boolean {
  return (
    kind === 'background_service_worker' ||
    kind === 'content_script' ||
    kind === 'action_popup_script' ||
    kind === 'web_accessible_script' ||
    kind === 'imported_module'
  );
}

function looksLikeScript(p: string): boolean {
  const e = extname(p).toLowerCase();
  return ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'].includes(e);
}
