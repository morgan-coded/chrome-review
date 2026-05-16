// regression coverage corpus fixture.
// Each permission maps 1:1 to an ApiUsageDerivation (and, for
// escape_scope, to a specific escape form) so the expectation file can
// assert derivation / escapeForm for every enum value without
// cross-namespace pollution.

import { tabsFromHelpers } from './helpers.js';

// direct: chrome.alarms.create
chrome.alarms.create('alarm1', { when: Date.now() + 1000 });

// local_alias: const c = chrome → c.bookmarks
const c = chrome;
c.bookmarks.getTree(function () {});

// destructure: const { cookies } = chrome → cookies.getAll
const { cookies } = chrome;
cookies.getAll({}, function () {});

// cross_module: import { tabsFromHelpers } from './helpers.js' →
// tabsFromHelpers.query (helpers.js does `export const { tabs: tabsFromHelpers } = chrome`).
tabsFromHelpers.query({ active: true });

// escape_scope (form=function_scope): function-scope const binding
// is NOT on the top-level-const happy path, so uses inside the fn
// surface as escape_scope / function_scope.
function useHistory() {
  const h = chrome;
  h.history.search({ text: '' }, function () {});
}
useHistory();

// escape_scope (form=top_level_let): top-level let is mutable and
// escapes the immutability invariant.
let n = chrome;
n.notifications.getAll(function () {});

// escape_scope (form=object_property_store): obj.api = chrome stores
// chrome into a member location; obj.api.storage.local.get resolves
// via the escapeMemberAliases longest-prefix matcher.
const obj = {};
obj.api = chrome;
obj.api.storage.local.get(['k'], function () {});

// escape_scope (form=return_escape): returned-alias pattern added in
// regression coverage Path A. f() returns chrome; the
// callsite binds the return value to `dl` and a subsequent
// dl.downloads.download() usage surfaces as chrome.downloads.download
// with derivedFrom=escape_scope, escapeForm=return_escape.
function getChrome() {
  const inner = chrome;
  return inner;
}
const dl = getChrome();
dl.downloads.download({ url: 'https://example.com/report.pdf' });
