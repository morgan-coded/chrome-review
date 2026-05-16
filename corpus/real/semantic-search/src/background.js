const OFFSCREEN_URL = "ui/offscreen/offscreen.html";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Keep requests from hanging forever. User requested 10 minute timeouts.
const TEN_MINUTES_MS = 10 * 60 * 1000;

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      }
    );
  });
}

async function ensureOffscreen() {
  if (!chrome.offscreen) {
    throw new Error("chrome.offscreen is not available (Chrome too old or missing permission)");
  }

  const contexts = await chrome.runtime.getContexts?.({}).catch(() => []);
  const has = Array.isArray(contexts) && contexts.some((c) => c.contextType === "OFFSCREEN_DOCUMENT");
  if (has) return true;

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ["WORKERS"],
    justification: "Keep one shared WebLLM engine loaded and reused across tabs."
  });

  await sleep(50);
  return true;
}

async function sendToOffscreen(msg) {
  const MAX_TRIES = 5;
  let lastErr = null;

  for (let i = 0; i < MAX_TRIES; i++) {
    try {
      await ensureOffscreen();
      return await withTimeout(
        chrome.runtime.sendMessage({ ...msg, to: "offscreen" }),
        TEN_MINUTES_MS,
        `offscreen:${msg?.type || "UNKNOWN"}`
      );
    } catch (e) {
      const msgText = String(e?.message || e);
      lastErr = e;

      if (msgText.includes("Receiving end does not exist")) {
        await sleep(150);
        continue;
      }

      throw e;
    }
  }

  throw lastErr || new Error("Failed to reach offscreen");
}

chrome.runtime.onInstalled.addListener(() => {
  ensureOffscreen().catch((e) => console.error("[bg] ensureOffscreen onInstalled failed:", e));
});

chrome.runtime.onStartup.addListener(() => {
  ensureOffscreen().catch((e) => console.error("[bg] ensureOffscreen onStartup failed:", e));
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.type === "MODEL_STATUS" || msg?.type === "MODEL_PROGRESS") {
        const key = "sf_model_state";
        const existing = await chrome.storage.local.get(key).catch(() => ({}));
        const state = existing?.[key] && typeof existing[key] === "object" ? existing[key] : {};

        const model = String(msg.model || "");
        if (model) {
          state[model] = {
            ...(state[model] || {}),
            ...msg,
            ts: Date.now()
          };
          await chrome.storage.local.set({ [key]: state }).catch(() => {});
        }

        sendResponse({ ok: true });
        return;
      }

      if (msg?.type === "PING") {
        const res = await sendToOffscreen({ type: "PING" });
        sendResponse(res);
        return;
      }

      if (msg?.type === "OPTIMIZE_QUERY") {
        const res = await sendToOffscreen({
          type: "OPTIMIZE_QUERY",
          id: msg.id,
          query: msg.query
        });
        sendResponse(res);
        return;
      }

      if (msg?.type === "EMBED_TEXTS") {
        const res = await sendToOffscreen({
          type: "EMBED_TEXTS",
          id: msg.id,
          pageUrl: msg.pageUrl,
          cache: !!msg.cache,
          texts: Array.isArray(msg.texts) ? msg.texts : []
        });
        sendResponse(res);
        return;
      }

      sendResponse({ ok: false, error: "unknown message type", got: msg?.type });
    } catch (e) {
      console.error("[bg] onMessage error:", e);
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();

  return true;
});
