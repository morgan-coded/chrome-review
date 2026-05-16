const form = document.getElementById("search-form");
const queryInput = document.getElementById("query");
const usePhi3El = document.getElementById("use-phi3");
const openSettingsEl = document.getElementById("open-settings");
const modelStatusEl = document.getElementById("model-status");
const statusEl = document.getElementById("status");
const resultsEl = document.getElementById("results");

const DEFAULT_SETTINGS = {
  aiEnabled: true,
  semanticThreshold: 0.60,
  topNKeyword: 200,
  topNNormal: 60,
  highlightCount: 10,
  temporalBoostEnabled: true,
  temporalBoostValue: 0.30
};

let currentSettings = { ...DEFAULT_SETTINGS };

let pollTimer = null;

function formatSearchProgress(state) {
  if (!state) return "";
  const phase = state.phase || "Searching";
  const pct = (typeof state.progress === "number" && Number.isFinite(state.progress)) ? ` ${Math.round(state.progress)}%` : "";
  const txt = state.text ? ` ${state.text}` : "";
  return `${phase}${pct}${txt}…`.trim();
}

function startPollingSearchState() {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    restoreFromActiveTab();
  }, 500);
}

function stopPollingSearchState() {
  if (!pollTimer) return;
  clearInterval(pollTimer);
  pollTimer = null;
}

function loadSettings(cb) {
  chrome.storage.sync.get(DEFAULT_SETTINGS, (items) => {
    currentSettings = { ...DEFAULT_SETTINGS, ...items };
    // Keep checkbox in sync with settings (AI support toggle)
    usePhi3El.checked = !!currentSettings.aiEnabled;
    if (typeof cb === "function") cb(currentSettings);
  });
}

function setStatus(msg) {
  statusEl.textContent = msg || "";
}

function setModelStatus(msg) {
  modelStatusEl.textContent = msg || "";
}

function renderResults(results) {
  resultsEl.innerHTML = "";

  if (!results || results.length === 0) {
    resultsEl.textContent = "No relevant passages found.";
    return;
  }

  results.forEach((r) => {
    const div = document.createElement("div");
    div.className = "result";

    const score = document.createElement("div");
    score.className = "result-score";

    const embedRank = r.embed_rank != null ? `E#${r.embed_rank}` : "E#-";
    const phiRank = r.phi_rank != null ? `Φ#${r.phi_rank}` : "Φ#-";
    score.textContent = `${embedRank} → ${phiRank}   Score: ${r.score.toFixed(3)}`;

    const snippet = document.createElement("div");
    snippet.className = "result-snippet";
    snippet.textContent = r.snippet;

    div.appendChild(score);
    div.appendChild(snippet);

    div.addEventListener("click", () => {
      chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (!tabs[0]) return;
        chrome.tabs.sendMessage(tabs[0].id, {
          type: "SEMANTIC_GO_TO_RESULT",
          index: r.index
        });
      });
    });

    resultsEl.appendChild(div);
  });
}

openSettingsEl.addEventListener("click", () => {
  if (chrome.runtime.openOptionsPage) {
    chrome.runtime.openOptionsPage();
  } else {
    window.open(chrome.runtime.getURL("ui/settings/settings.html"));
  }
});

// Live update settings while popup is open
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync") return;
  for (const k of Object.keys(DEFAULT_SETTINGS)) {
    if (changes[k]) currentSettings[k] = changes[k].newValue;
  }
  usePhi3El.checked = !!currentSettings.aiEnabled;
});

usePhi3El.addEventListener("change", () => {
  // Persist the AI toggle so Settings page stays in sync.
  chrome.storage.sync.set({ aiEnabled: !!usePhi3El.checked });
});


form.addEventListener("submit", (e) => {
  e.preventDefault();
  const query = queryInput.value.trim();
  if (!query) return;

  setStatus("Searching…");
  resultsEl.innerHTML = "";
  startPollingSearchState();

  // Make sure we use the newest settings at search time
  loadSettings(() => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (!tabs[0]) return setStatus("No active tab.");

    // Persist immediate UI so reopening popup can restore.
    chrome.storage.local.set({ sf_last_popup_query: query }).catch(() => {});

    chrome.tabs.sendMessage(
      tabs[0].id,
      {
        type: "SEMANTIC_SEARCH",
        query,
        usePhi3: !!usePhi3El.checked,
        settings: {
          semanticThreshold: Number(currentSettings.semanticThreshold),
          topNKeyword: Number(currentSettings.topNKeyword),
          topNNormal: Number(currentSettings.topNNormal),
          highlightCount: Number(currentSettings.highlightCount),
          temporalBoostEnabled: !!currentSettings.temporalBoostEnabled,
          temporalBoostValue: Number(currentSettings.temporalBoostValue)
        }
      },
      (response) => {
        if (chrome.runtime.lastError) {
          stopPollingSearchState();
          return setStatus("Error: " + chrome.runtime.lastError.message);
        }
        if (!response) {
          stopPollingSearchState();
          return setStatus("No response from page.");
        }
        if (response.error) {
          stopPollingSearchState();
          return setStatus("Error: " + response.error);
        }

        stopPollingSearchState();
        setStatus(`Found ${response.results.length} matches.`);
        renderResults(response.results);
      }
    );
    });
  });
});


// -------------------- Restore state on open --------------------

async function restoreFromActiveTab() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (!tabs[0]) return;

    chrome.tabs.sendMessage(tabs[0].id, { type: "GET_SEARCH_STATE" }, (resp) => {
      // If content script isn't available, do nothing.
      if (chrome.runtime.lastError) return;
      const state = resp?.state || null;
      if (!state) return;

      if (state.status === "running") {
        setStatus(formatSearchProgress(state) || "Searching…");
        resultsEl.innerHTML = "";
        if (state.query) queryInput.value = state.query;
        startPollingSearchState();
        return;
      }

      if (state.status === "error") {
        stopPollingSearchState();
        setStatus("Error: " + (state.error || "Unknown error"));
        if (state.query) queryInput.value = state.query;
        return;
      }

      if (state.status === "done") {
        stopPollingSearchState();
        if (state.query) queryInput.value = state.query;
        const results = Array.isArray(state.results) ? state.results : [];
        setStatus(`Found ${results.length} matches.`);
        renderResults(results);
      }
    });
  });
}

async function restoreModelState() {
  const key = "sf_model_state";
  try {
    const obj = await chrome.storage.local.get(key);
    const state = obj?.[key] || {};
    const llm = state?.llm;

    if (llm?.status === "loaded") {
      setModelStatus("Model: loaded");
      return;
    }

    if (llm?.status === "loading") {
      const pct = typeof llm.progress === "number" ? `${llm.progress}%` : "";
      const txt = llm.text ? ` ${llm.text}` : "";
      setModelStatus(`Model: loading ${pct}${txt}`.trim());
      return;
    }

    setModelStatus("");
  } catch {
    setModelStatus("");
  }
}

// Listen for progress updates while popup is open
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "MODEL_STATUS" && msg.model === "llm") {
    if (msg.status === "loaded") {
      setModelStatus("Model: loaded");
    } else if (msg.status === "loading") {
      setModelStatus("Model: loading…");
    }
  }

  if (msg?.type === "MODEL_PROGRESS" && msg.model === "llm") {
    const pct = typeof msg.progress === "number" ? `${msg.progress}%` : "";
    const txt = msg.text ? ` ${msg.text}` : "";
    setModelStatus(`Model: loading ${pct}${txt}`.trim());
  }
});

// Initial load
loadSettings();
restoreModelState();
restoreFromActiveTab();
