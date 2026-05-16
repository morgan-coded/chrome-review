(function injectPageModel() {
  // Avoid injecting twice
  if (window.__SEMANTIC_FINDER_INJECTED__) return;
  window.__SEMANTIC_FINDER_INJECTED__ = true;

  const script = document.createElement("script");
  script.src = chrome.runtime.getURL("src/pageModel.js");
  script.type = "module";

  script.onload = () => {
    script.remove();
  };

  script.onerror = (e) => {
    console.error("SemanticFinder: pageModel injection failed", e);
  };

  (document.head || document.documentElement).appendChild(script);
})();

window.addEventListener("message", async (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || data.source !== "SemanticFinder") return;
  if (data.type !== "OPTIMIZE_QUERY" && data.type !== "EMBED_TEXTS") return;

  const isEmbed = data.type === "EMBED_TEXTS";
  const respType = isEmbed ? "EMBED_TEXTS_RESULT" : "OPTIMIZE_QUERY_RESULT";

  try {
    const payload = isEmbed
      ? { type: "EMBED_TEXTS", id: data.id, pageUrl: data.pageUrl, cache: data.cache, texts: data.texts }
      : { type: "OPTIMIZE_QUERY", id: data.id, query: data.query };

    const res = await chrome.runtime.sendMessage(payload);

    window.postMessage({
      source: "SemanticFinder",
      type: respType,
      id: data.id,
      result: res
    }, "*");
  } catch (e) {
    window.postMessage({
      source: "SemanticFinder",
      type: respType,
      id: data.id,
      result: { ok: false, id: data.id, error: String(e?.message || e) }
    }, "*");
  }
});


const pending = {};
const TEN_MINUTES_MS = 10 * 60 * 1000;

async function setTabState(tabId, state) {
  if (!tabId) return;
  const key = `sf_tab_state_${tabId}`;
  try {
    await chrome.storage.local.set({ [key]: state });
  } catch {
  }
}

async function getTabState(tabId) {
  if (!tabId) return null;
  const key = `sf_tab_state_${tabId}`;
  try {
    const obj = await chrome.storage.local.get(key);
    return obj?.[key] || null;
  } catch {
    return null;
  }
}
let pageReady = false;

window.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || msg.source !== "SemanticFinder") return;

  if (msg.type === "READY") {
    pageReady = true;
    return;
  }

  if (msg.type === "RESULTS") {
    const entry = pending[msg.id];
    const tabId = entry?.tabId;

    setTabState(tabId, {
      status: msg.error ? "error" : "done",
      query: entry?.query || null,
      results: Array.isArray(msg.results) ? msg.results : [],
      error: msg.error || null,
      updatedAt: Date.now()
    });

    if (!entry) return;
    try {
      clearTimeout(entry.timer);
      try {
        entry.sendResponse({ results: msg.results, error: msg.error });
      } catch {
      }
    } finally {
      delete pending[msg.id];
    }
  }

  if (msg.type === "PROGRESS") {
    const entry = pending[msg.id];
    const tabId = entry?.tabId;

    setTabState(tabId, {
      status: "running",
      query: entry?.query || null,
      results: [],
      error: null,
      phase: msg.phase || "Searching",
      progress: (typeof msg.progress === "number" ? msg.progress : null),
      text: msg.text || "",
      updatedAt: Date.now()
    });

    return;
  }
});


chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "GET_SEARCH_STATE") {
    const tabId = sender?.tab?.id;
    getTabState(tabId).then((state) => {
      sendResponse({ ok: true, state });
    });
    return true;
  }

  if (message.type === "SEMANTIC_SEARCH") {
    const id = Math.random().toString(36).slice(2);
    const tabId = sender?.tab?.id;

    setTabState(tabId, {
      status: "running",
      query: message.query,
      results: [],
      error: null,
      phase: "Searching",
      progress: null,
      text: "",
      updatedAt: Date.now()
    });

    const timer = setTimeout(() => {
      const entry = pending[id];
      if (!entry) return;
      const err = "Search timed out (page did not respond)";
      try {
        entry.sendResponse({ results: [], error: err });
      } catch {
      }

      setTabState(entry.tabId, {
        status: "error",
        query: entry.query || null,
        results: [],
        error: err,
        updatedAt: Date.now()
      });
      delete pending[id];
    }, TEN_MINUTES_MS);

    pending[id] = { sendResponse, timer, tabId, query: message.query };

    window.postMessage(
      {
        source: "SemanticFinder",
        type: "SEARCH",
        id,
        query: message.query,
        usePhi3: !!message.usePhi3,
        settings: message.settings || null
      },
      "*"
    );

    return true;
  }

  if (message.type === "SEMANTIC_GO_TO_RESULT") {
    window.postMessage(
      { source: "SemanticFinder", type: "GO_TO", index: message.index },
      "*"
    );
    sendResponse({ ok: true });
  }
});
