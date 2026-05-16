const DEFAULT_SETTINGS = {
  aiEnabled: true,
  semanticThreshold: 0.60,
  topNKeyword: 200,
  topNNormal: 60,
  highlightCount: 10,
  temporalBoostEnabled: true,
  temporalBoostValue: 0.30
};

let lastSaved = { ...DEFAULT_SETTINGS };

function $(id) {
  return document.getElementById(id);
}

const els = {
  aiEnabled: $("aiEnabled"),
  semanticThreshold: $("semanticThreshold"),
  topNKeyword: $("topNKeyword"),
  topNNormal: $("topNNormal"),
  highlightCount: $("highlightCount"),
  temporalBoostEnabled: $("temporalBoostEnabled"),
  temporalBoostValue: $("temporalBoostValue"),
  save: $("save"),
  def: $("default"),
  reset: $("reset"),
  status: $("status")
};

function setStatus(msg) {
  els.status.textContent = msg || "";
}

function loadSettings() {
  chrome.storage.sync.get(DEFAULT_SETTINGS, (items) => {
    lastSaved = { ...DEFAULT_SETTINGS, ...items };
    applyToForm(lastSaved);
  });
}

function applyToForm(items) {
  els.aiEnabled.checked = !!items.aiEnabled;
  els.semanticThreshold.value = Number(items.semanticThreshold);
  els.topNKeyword.value = Number(items.topNKeyword);
  els.topNNormal.value = Number(items.topNNormal);
  els.highlightCount.value = Number(items.highlightCount);
  els.temporalBoostEnabled.checked = !!items.temporalBoostEnabled;
  els.temporalBoostValue.value = Number(items.temporalBoostValue);
}

function readForm() {
  return {
    aiEnabled: !!els.aiEnabled.checked,
    semanticThreshold: Number(els.semanticThreshold.value),
    topNKeyword: Number(els.topNKeyword.value),
    topNNormal: Number(els.topNNormal.value),
    highlightCount: Number(els.highlightCount.value),
    temporalBoostEnabled: !!els.temporalBoostEnabled.checked,
    temporalBoostValue: Number(els.temporalBoostValue.value)
  };
}

function clampSettings(s) {
  const out = { ...s };
  if (!Number.isFinite(out.semanticThreshold)) out.semanticThreshold = DEFAULT_SETTINGS.semanticThreshold;
  out.semanticThreshold = Math.min(1, Math.max(0, out.semanticThreshold));

  const intFields = ["topNKeyword", "topNNormal", "highlightCount"];
  for (const f of intFields) {
    if (!Number.isFinite(out[f])) out[f] = DEFAULT_SETTINGS[f];
    out[f] = Math.max(1, Math.round(out[f]));
  }

  if (!Number.isFinite(out.temporalBoostValue)) out.temporalBoostValue = DEFAULT_SETTINGS.temporalBoostValue;
  out.temporalBoostValue = Math.max(0, out.temporalBoostValue);

  return out;
}

els.save.addEventListener("click", () => {
  const settings = clampSettings(readForm());
  chrome.storage.sync.set(settings, () => {
    lastSaved = { ...lastSaved, ...settings };
    setStatus("Saved.");
    setTimeout(() => setStatus(""), 1200);
  });
});

// Default (recommended): write the original baseline settings to storage.
els.def.addEventListener("click", () => {
  chrome.storage.sync.set(DEFAULT_SETTINGS, () => {
    loadSettings();
    setStatus("Set to default settings.");
    setTimeout(() => setStatus(""), 1200);
  });
});

// Revert: restore the form inputs back to last saved values (does not write storage).
els.reset.addEventListener("click", () => {
  applyToForm(lastSaved);
  setStatus("Reverted unsaved changes.");
  setTimeout(() => setStatus(""), 1200);
});

loadSettings();
