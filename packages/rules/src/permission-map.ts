import type { KnownPermissionFamily } from '@chrome-review/types';
import { KNOWN_PERMISSION_FAMILIES } from '@chrome-review/types';

/**
 * Maps a chrome/browser API namespace (the segment right after chrome.) to
 * the permission family (or families) that usage typically requires.
 *
 * This is intentionally conservative. We only assert a mapping when it's
 * documented and unambiguous. When multiple permissions may apply, we list
 * them and the diff engine treats any one as coverage.
 */
export const NAMESPACE_TO_PERMISSIONS: Record<string, KnownPermissionFamily[]> = {
  // Initial set (initial analyzer work).
  tabs: ['tabs'],
  storage: ['storage'],
  scripting: ['scripting'],
  runtime: ['runtime'],
  alarms: ['alarms'],
  notifications: ['notifications'],
  contextMenus: ['contextMenus'],
  bookmarks: ['bookmarks'],
  history: ['history'],
  webNavigation: ['webNavigation'],
  identity: ['identity'],
  cookies: ['cookies'],
  downloads: ['downloads'],
  declarativeNetRequest: ['declarativeNetRequest'],
  webRequest: ['webRequest'],
  offscreen: ['offscreen'],
  management: ['management'],
  topSites: ['topSites'],
  tts: ['tts'],
  tabGroups: ['tabGroups'],
  debugger: ['debugger'],
  // clipboardRead / clipboardWrite are intentionally NOT mapped from a
  // chrome.* namespace: real clipboard access goes through the standard
  // navigator.clipboard / document.execCommand DOM APIs, not chrome.*.
  // Static detection of clipboard usage from the DOM side is unreliable
  // (it would require pattern-matching navigator.clipboard.writeText(...)
  // calls, which lack any chrome.* tie-in). They are listed in
  // PERMISSION_PARTIAL_FAMILIES so the diff engine can produce honest
  // partial coverage notes when they're declared.
  // unlimitedStorage similarly has no chrome.* surface; see
  // PERMISSION_DECLARATIVE_ONLY below.
};

/**
 * Some APIs do not require a named permission but are still worth noting
 * (e.g. chrome.action does not require a permission — don't treat its usage
 * as evidence for anything).
 */
export const NAMESPACE_WITHOUT_PERMISSION = new Set<string>([
  'action',
  'i18n',
  'extension',
  'devtools',
]);

/**
 * Permission families that the analyzer reports on when declared but does NOT
 * flag as "undeclared_but_used" if only their evidence appears without the
 * permission being declared. `runtime` is the canonical case: chrome.runtime.*
 * APIs are broadly usable without declaring "runtime".
 */
export const PERMISSION_NOT_REQUIRED_WHEN_ONLY_USED = new Set<string>(['runtime']);

/**
 * Permissions whose undeclared usage is genuinely ambiguous — the API can be
 * called without the permission for basic use, but certain fields or options
 * require it. These are reported as MEDIUM confidence with a specific note,
 * not as HIGH "Chrome will reject".
 *
 * `tabs` is the canonical nuance: chrome.tabs.query() works without "tabs",
 * but accessing `tab.url`/`tab.title`/`tab.favIconUrl` on the returned tabs
 * requires either the "tabs" permission or a matching host_permission.
 */
export const PERMISSION_USAGE_NUANCED: Record<string, { note: string }> = {
  tabs: {
    note: 'chrome.tabs.* usage detected. Basic methods do not require the "tabs" permission, but reading tab.url/title/favIconUrl does unless a matching host_permission covers the tab. Confirm whether this extension needs those fields.',
  },
};

/**
 * Permissions whose static detection through chrome.* is genuinely
 * unreliable. When declared, the diff engine emits a LOW-tier
 * "declared, partial-coverage" finding rather than HIGH/MEDIUM, with a
 * specific note explaining the limitation. When NOT declared but a
 * fragile heuristic suggests usage, we say nothing — false positives
 * here are worse than false negatives.
 *
 * Tier rationale :
 *   - Real clipboardRead/clipboardWrite access is via navigator.clipboard
 *     and document.execCommand('copy'/'paste') from the DOM side. There
 *     is no `chrome.clipboard*` namespace. Static detection from
 *     navigator.clipboard is possible but the "clipboardRead vs
 *     clipboardWrite" distinction is encoded in WHICH method is called
 *     (read* vs write*), and a real extension may call them dynamically
 *     or via wrapper. We label these "partial" so users know not to
 *     trust the absence of a finding.
 */
export const PERMISSION_PARTIAL_FAMILIES: Record<string, { note: string }> = {
  clipboardRead: {
    note: 'clipboardRead governs reading from the system clipboard. Real usage is via navigator.clipboard.readText() / document.execCommand("paste") in the DOM, NOT via a chrome.* namespace. The analyzer cannot reliably detect this statically; declared presence is acknowledged but coverage is partial.',
  },
  clipboardWrite: {
    note: 'clipboardWrite governs writing to the system clipboard. Real usage is via navigator.clipboard.writeText() / document.execCommand("copy") in the DOM, NOT via a chrome.* namespace. The analyzer cannot reliably detect this statically; declared presence is acknowledged but coverage is partial.',
  },
};

/**
 * Permissions that have NO chrome.* surface area — they're purely
 * declarative. Declaring them grants a capability that the runtime
 * applies behind the scenes; there is nothing to "use" via API.
 *
 * Tier rationale :
 *   When declared, the diff engine MUST NOT report these as "declared
 *   no_evidence / unused" — that would be false. Instead it reports
 *   declared_manifest_wired with a LOW tier and an explanatory note.
 */
export const PERMISSION_DECLARATIVE_ONLY: Record<string, { note: string }> = {
  unlimitedStorage: {
    note: 'unlimitedStorage is a declarative permission with no chrome.* API surface. Declaring it lifts the storage quota; there is nothing to "call" at runtime. Treat declared presence as the implementation.',
  },
};

/**
 * webRequest informational note: chrome.webRequest.onBeforeRequest et al.
 * still work for OBSERVATION in MV3, but the BLOCKING variants
 * (webRequestBlocking permission) are deprecated for non-enterprise
 * extensions and webRequest *response* modification is no longer
 * supported. The diff engine attaches this note to webRequest findings
 * so users see the MV3 caveat in the report.
 */
export const PERMISSION_NOTES: Record<string, string> = {
  webRequest:
    'chrome.webRequest.* is still usable for observation in MV3, but the blocking modes (require "webRequestBlocking") are deprecated for non-enterprise extensions. Use declarativeNetRequest for blocking behavior instead.',
};

export function isKnownPermissionFamily(p: string): p is KnownPermissionFamily {
  return (KNOWN_PERMISSION_FAMILIES as readonly string[]).includes(p);
}
