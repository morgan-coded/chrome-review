import { readFileSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import type { EntryPoint, RemoteCodeFinding, SourceLocation } from '@chrome-review/types';

export interface HtmlScanResult {
  /** Local script files referenced via <script src="..."> with a relative path. */
  localScripts: EntryPoint[];
  /** Remote <script src="http(s)://..."> findings — these are material for remote-code rules. */
  remoteScripts: RemoteCodeFinding[];
  /** Whether we hit inline <script> blocks (informational; CSP rules catch these). */
  inlineScriptCount: number;
}

/**
 * Lightweight HTML script-tag scanner. Intentionally regex-based: we want
 * fast, predictable behavior and we do not execute or render HTML. We
 * extract <script src="..."> and count inline blocks.
 */
export function scanHtmlForScripts(extensionRoot: string, htmlRelPath: string): HtmlScanResult {
  const htmlAbs = join(extensionRoot, htmlRelPath);
  const source = readFileSync(htmlAbs, 'utf8');
  const lineIndex = buildLineIndex(source);

  const localScripts: EntryPoint[] = [];
  const remoteScripts: RemoteCodeFinding[] = [];
  let inlineScriptCount = 0;

  // Match <script ...> opening tags; capture attributes and position.
  const scriptRe = /<script\b([^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = scriptRe.exec(source)) !== null) {
    const attrs = m[1] ?? '';
    const loc = offsetToLoc(lineIndex, m.index, htmlRelPath);

    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
    if (!srcMatch) {
      inlineScriptCount++;
      continue;
    }
    const src = (srcMatch[1] ?? srcMatch[2] ?? '').trim();
    if (!src) continue;

    if (/^https?:\/\//i.test(src) || src.startsWith('//')) {
      remoteScripts.push({
        kind: 'html_remote_script_src',
        loc,
        confidence: 'HIGH',
        explanation:
          'External <script src> points to a remote URL. Chrome Web Store disallows executing remotely hosted code in MV3.',
        snippet: truncate(src, 200),
      });
      continue;
    }

    // data:, blob:, chrome-extension:// etc — flag but do not treat as a local file.
    if (/^(data|blob|chrome-extension|javascript):/i.test(src)) {
      remoteScripts.push({
        kind: 'html_remote_script_src',
        loc,
        confidence: 'MEDIUM',
        explanation: `<script src> uses a ${src.split(':')[0]}: URL. Review manually.`,
        snippet: truncate(src, 200),
      });
      continue;
    }

    // CLI coverage workcorollary: a leading `/` in a <script src> means
    // extension-root, not filesystem-root — matching the manifest
    // parser's leading-slash convention. Without this, a real-world
    // `<script src="/sidepanel/script.js">` in a side-panel HTML at
    // `sidepanel/index.html` was being double-joined to
    // `sidepanel/sidepanel/script.js`, then unparseable. The fix
    // applies to all HTML entry points (popup/options/side-panel)
    // uniformly.
    const htmlDir = dirname(htmlRelPath);
    const resolved = src.startsWith('/')
      ? normalize(src.replace(/^\/+/, '')).replace(/\\/g, '/')
      : normalize(join(htmlDir, src)).replace(/\\/g, '/');
    localScripts.push({
      kind: 'action_popup_script',
      file: resolved,
      declaredAt: loc,
    });
  }

  return { localScripts, remoteScripts, inlineScriptCount };
}

function buildLineIndex(source: string): number[] {
  const offsets = [0];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') offsets.push(i + 1);
  }
  return offsets;
}

function offsetToLoc(lineIndex: number[], offset: number, file: string): SourceLocation {
  let lo = 0;
  let hi = lineIndex.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    const val = lineIndex[mid];
    if (val !== undefined && val <= offset) lo = mid;
    else hi = mid - 1;
  }
  const lineStart = lineIndex[lo] ?? 0;
  return { file, line: lo + 1, column: offset - lineStart + 1 };
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}
