import { readFileSync, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import type { DeclaredString, DnrRuleSetSummary, ManifestAnalysis } from '@chrome-review/types';

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_RULES_COLLECTED = 10_000;

/**
 * Read + summarize the declarativeNetRequest rule resources referenced from
 * the manifest. We parse each file as JSON and pull out a tightly-scoped
 * set of fields used by the permission-diff and host-scope rules.
 *
 * This function never throws. On any error we produce a summary with an
 * explanatory `message` and leave the caller to decide confidence.
 */
export function summarizeDnrRuleSets(
  extensionRoot: string,
  manifest: ManifestAnalysis,
): DnrRuleSetSummary[] {
  const out: DnrRuleSetSummary[] = [];
  for (const rr of manifest.declarativeNetRequestRuleResources) {
    out.push(summarizeOne(extensionRoot, rr));
  }
  return out;
}

function summarizeOne(extensionRoot: string, rr: DeclaredString): DnrRuleSetSummary {
  const base: DnrRuleSetSummary = {
    path: rr.value,
    declaredAt: rr.loc,
    status: 'parsed',
    ruleCount: 0,
    urlFilters: [],
    regexFilterCount: 0,
    requestDomains: [],
    initiatorDomains: [],
    actionTypes: {},
    resourceTypes: {},
  };

  const abs = join(extensionRoot, rr.value);
  const resolved = normalize(abs);
  if (!resolved.startsWith(normalize(extensionRoot))) {
    return { ...base, status: 'file_missing', message: 'DNR rule path escapes extension root.' };
  }

  let size: number;
  try {
    const st = statSync(resolved);
    if (!st.isFile()) {
      return { ...base, status: 'file_missing', message: 'DNR rule path is not a regular file.' };
    }
    size = st.size;
  } catch (err) {
    return {
      ...base,
      status: 'file_missing',
      message: err instanceof Error ? err.message : String(err),
    };
  }

  if (size > MAX_BYTES) {
    return {
      ...base,
      status: 'too_large',
      message: `DNR rule file is ${(size / 1024 / 1024).toFixed(1)}MB — skipped for safety. Review manually.`,
    };
  }

  let raw: string;
  try {
    raw = readFileSync(resolved, 'utf8');
  } catch (err) {
    return {
      ...base,
      status: 'file_missing',
      message: err instanceof Error ? err.message : String(err),
    };
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    return {
      ...base,
      status: 'parse_error',
      message: `DNR rule JSON is malformed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!Array.isArray(json)) {
    return {
      ...base,
      status: 'not_an_array',
      message: 'DNR rule file must be a top-level JSON array of rule objects.',
    };
  }

  const urlFilters: string[] = [];
  const requestDomains = new Set<string>();
  const initiatorDomains = new Set<string>();
  const actionTypes: Record<string, number> = {};
  const resourceTypes: Record<string, number> = {};
  let regexFilterCount = 0;

  const cap = Math.min(json.length, MAX_RULES_COLLECTED);
  for (let i = 0; i < cap; i++) {
    const rule = json[i];
    if (!rule || typeof rule !== 'object') continue;

    const action = (rule as Record<string, unknown>).action;
    if (action && typeof action === 'object') {
      const type = (action as Record<string, unknown>).type;
      if (typeof type === 'string') {
        actionTypes[type] = (actionTypes[type] ?? 0) + 1;
      }
    }

    const condition = (rule as Record<string, unknown>).condition;
    if (condition && typeof condition === 'object') {
      const c = condition as Record<string, unknown>;
      if (typeof c.urlFilter === 'string') urlFilters.push(c.urlFilter);
      if (typeof c.regexFilter === 'string') regexFilterCount++;
      const reqDomains = c.requestDomains;
      if (Array.isArray(reqDomains)) {
        for (const d of reqDomains) if (typeof d === 'string') requestDomains.add(d);
      }
      const initDomains = c.initiatorDomains;
      if (Array.isArray(initDomains)) {
        for (const d of initDomains) if (typeof d === 'string') initiatorDomains.add(d);
      }
      const resTypes = c.resourceTypes;
      if (Array.isArray(resTypes)) {
        for (const t of resTypes) {
          if (typeof t === 'string') {
            resourceTypes[t] = (resourceTypes[t] ?? 0) + 1;
          }
        }
      }
    }
  }

  // Count-only rule count — ruleCount can exceed MAX_RULES_COLLECTED; we still
  // want to report the true total.
  const trueRuleCount = json.length;
  const message =
    cap < json.length
      ? `Collected fields from the first ${cap} of ${json.length} rules; later rules counted but not summarized.`
      : undefined;

  return {
    ...base,
    status: 'parsed',
    ruleCount: trueRuleCount,
    urlFilters,
    regexFilterCount,
    requestDomains: [...requestDomains],
    initiatorDomains: [...initiatorDomains],
    actionTypes,
    resourceTypes,
    ...(message ? { message } : {}),
  };
}
