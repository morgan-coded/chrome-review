import { existsSync } from 'node:fs';
import { join, normalize } from 'node:path';
import type { EntryPoint, ManifestAnalysis, UnresolvedReference } from '@chrome-review/types';

/**
 * Resolve entry points from a parsed manifest. HTML entry points (popup,
 * options) are emitted as popup_html / options_html — the HTML walker
 * will turn their <script src=...> references into script entry points.
 */
export function resolveManifestEntryPoints(
  extensionRoot: string,
  manifest: ManifestAnalysis,
): { entryPoints: EntryPoint[]; unresolved: UnresolvedReference[] } {
  const entryPoints: EntryPoint[] = [];
  const unresolved: UnresolvedReference[] = [];

  const push = (ep: EntryPoint): void => {
    entryPoints.push(ep);
  };

  if (manifest.backgroundServiceWorker) {
    const file = manifest.backgroundServiceWorker.value;
    if (fileExistsIn(extensionRoot, file)) {
      push({
        kind: 'background_service_worker',
        file: normalizeRelative(file),
        declaredAt: manifest.backgroundServiceWorker.loc,
      });
    } else {
      unresolved.push({
        reason: 'file_missing',
        from: manifest.backgroundServiceWorker.loc,
        specifier: file,
        message: 'Declared background service worker not found on disk.',
      });
    }
  }

  for (const cs of manifest.contentScripts) {
    for (const js of cs.js) {
      if (fileExistsIn(extensionRoot, js.value)) {
        push({
          kind: 'content_script',
          file: normalizeRelative(js.value),
          declaredAt: js.loc,
          matches: cs.matches,
        });
      } else {
        unresolved.push({
          reason: 'file_missing',
          from: js.loc,
          specifier: js.value,
          message: 'Declared content_script js file not found on disk.',
        });
      }
    }
  }

  if (manifest.actionPopupHtml) {
    const file = manifest.actionPopupHtml.value;
    if (fileExistsIn(extensionRoot, file)) {
      push({
        kind: 'popup_html',
        file: normalizeRelative(file),
        declaredAt: manifest.actionPopupHtml.loc,
      });
    } else {
      unresolved.push({
        reason: 'file_missing',
        from: manifest.actionPopupHtml.loc,
        specifier: file,
        message: 'Declared action.default_popup HTML not found on disk.',
      });
    }
  }

  if (manifest.optionsHtml) {
    const file = manifest.optionsHtml.value;
    if (fileExistsIn(extensionRoot, file)) {
      push({
        kind: 'options_html',
        file: normalizeRelative(file),
        declaredAt: manifest.optionsHtml.loc,
      });
    } else {
      unresolved.push({
        reason: 'file_missing',
        from: manifest.optionsHtml.loc,
        specifier: file,
        message: 'Declared options page HTML not found on disk.',
      });
    }
  }

  // side-panel support: side_panel.default_path. Mirrors
  // popup and options resolution exactly — emit a side_panel_html
  // entry point so the existing HTML walker picks up <script src>
  // references inside it. No new rule or finding type; the sidePanel
  // permission is already covered by the permission-diff auto-name-
  // match from initial analyzer coverage
  if (manifest.sidePanelHtml) {
    const file = manifest.sidePanelHtml.value;
    if (fileExistsIn(extensionRoot, file)) {
      push({
        kind: 'side_panel_html',
        file: normalizeRelative(file),
        declaredAt: manifest.sidePanelHtml.loc,
      });
    } else {
      unresolved.push({
        reason: 'file_missing',
        from: manifest.sidePanelHtml.loc,
        specifier: file,
        message: 'Declared side_panel.default_path HTML not found on disk.',
      });
    }
  }

  for (const war of manifest.webAccessibleResources) {
    if (looksLikeScript(war.value) && !containsGlob(war.value)) {
      if (fileExistsIn(extensionRoot, war.value)) {
        push({
          kind: 'web_accessible_script',
          file: normalizeRelative(war.value),
          declaredAt: war.loc,
        });
      }
    }
  }

  return { entryPoints, unresolved };
}

function fileExistsIn(root: string, relPath: string): boolean {
  const p = join(root, relPath);
  // Prevent path escape. Not a security-sensitive tool — but keep things sane.
  const resolved = normalize(p);
  if (!resolved.startsWith(normalize(root))) return false;
  return existsSync(resolved);
}

/**
 * Normalize a manifest-declared path to an extension-root-relative form.
 * Chrome treats a leading "/" as the extension root, not the filesystem root,
 * so we strip it before normalizing. Never emits a path that starts with "/"
 * or contains ".." — downstream code treats these as keys.
 */
function normalizeRelative(p: string): string {
  let s = normalize(p).replace(/\\/g, '/');
  while (s.startsWith('/')) s = s.slice(1);
  return s;
}

function looksLikeScript(p: string): boolean {
  return /\.(m?js|c?js|ts)$/i.test(p);
}

function containsGlob(p: string): boolean {
  return p.includes('*') || p.includes('?');
}
