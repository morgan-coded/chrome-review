import type { ParserReport, RemoteCodeFinding, RuleResult } from '@chrome-review/types';
import { runPermissionDiff } from './permission-diff.js';
import { runRemoteCodeRules } from './remote-code.js';
import { runHostScopeRules } from './host-scope.js';

export { runPermissionDiff } from './permission-diff.js';
export { runRemoteCodeRules } from './remote-code.js';
export { runHostScopeRules } from './host-scope.js';
export {
  NAMESPACE_TO_PERMISSIONS,
  NAMESPACE_WITHOUT_PERMISSION,
  isKnownPermissionFamily,
} from './permission-map.js';

/** Run all rules against a parser report. `preliminary` is the remote-code
 *  findings produced during parsing (HTML <script src> + AST-level eval/new
 *  Function/dynamic-import patterns). */
export function runRules(report: ParserReport, preliminary: RemoteCodeFinding[]): RuleResult {
  const perm = runPermissionDiff(report);
  const remote = runRemoteCodeRules(report, preliminary);
  const hostScope = runHostScopeRules(report);

  return {
    permissionFindings: perm.findings,
    remoteCodeFindings: remote.findings,
    hostScopeFindings: hostScope.findings,
    caveats: [...perm.caveats, ...remote.caveats, ...hostScope.caveats],
  };
}
