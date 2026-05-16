import { CreateMLCEngine } from "../vendor/web-llm.bundle.js";
import { pipeline, env } from "../vendor/transformers.bundle.js";

const DEBUG = false;
const log = (...args) => {
  if (DEBUG) console.log(...args);
};
const warn = (...args) => {
  if (DEBUG) console.warn(...args);
};

log("[offscreen] loaded");

function broadcast(msg) {
  try {
    chrome.runtime.sendMessage(msg).catch(() => {});
  } catch {
  }
}

//Optimization
const LLM_MODEL_ID = "Llama-3-8B-Instruct-q4f16_1-MLC";
let llmEnginePromise = null;

async function getLlmEngine() {
  if (llmEnginePromise) return llmEnginePromise;

  llmEnginePromise = (async () => {
    log("[offscreen] initializing WebLLM engine...");
    broadcast({ type: "MODEL_STATUS", model: "llm", status: "loading" });
    const engine = await CreateMLCEngine(LLM_MODEL_ID, {
      initProgressCallback: (p) => {
        try {
          const pct = typeof p?.progress === "number" ? Math.round(p.progress * 100) : null;
          const txt = p?.text ?? "";
          log(`[offscreen][progress] ${pct ?? ""}% ${txt}`.trim());
          broadcast({ type: "MODEL_PROGRESS", model: "llm", progress: pct, text: txt });
        } catch {
          log("[offscreen][progress]", p);
        }
      }
    });
    log("[offscreen] llm engine ready");
    broadcast({ type: "MODEL_STATUS", model: "llm", status: "loaded" });
    return engine;
  })();

  return llmEnginePromise;
}

async function optimizeQuery(engine, query) {
  const system =
    `Respond with ONLY 4-12 key words: names, events, dates, terms. No sentences. 

    Examples:
    Question: When was Japan invaded for the first time?
    Answer: Mongol invasions 1274 1281

    Question: First European contact with Japan?
    Answer: Portuguese traders 1543

    Question: When was the US invaded?
    Answer: War of 1812 British invasion"

    RULE:
    If you don't know the answer respond with ONLY key words most relevant to the search query`;

  const user = `User query: ${query}\nKeywords:`;

  const reply = await engine.chat.completions.create({
    messages: [
      { role: "system", content: system },
      { role: "user", content: user }
    ],
    temperature: 0.2,
    max_tokens: 80
  });

  const text = reply?.choices?.[0]?.message?.content ?? "";
  return text.trim();
}

getLlmEngine().catch((e) => warn("[offscreen] LLM warm-load failed:", e));


//Embeddings

const EMBED_MODEL_ID = "Xenova/all-mpnet-base-v2";
let embedderPromise = null;

const memCache = new Map();

const DB_NAME = "semantic_finder_embeddings";
const DB_VERSION = 1;
const STORE = "embeddings";
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

async function idbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const st = tx.objectStore(STORE);
    const req = st.get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(key, buffer) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    const st = tx.objectStore(STORE);
    st.put({ key, buffer, ts: Date.now() });
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const arr = Array.from(new Uint8Array(digest));
  return arr.map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function getEmbedder() {
  if (embedderPromise) return embedderPromise;

  embedderPromise = (async () => {
    log("[offscreen] initializing embedding model...");
    broadcast({ type: "MODEL_STATUS", model: "embed", status: "loading" });

    env.allowLocalModels = false;

    const extractor = await pipeline("feature-extraction", EMBED_MODEL_ID);
    log("[offscreen] embedding model ready");
    broadcast({ type: "MODEL_STATUS", model: "embed", status: "loaded" });
    return extractor;
  })();

  return embedderPromise;
}

function splitBatched(dims, data, n) {
  const batch = Array.isArray(dims) && dims.length >= 1 ? dims[0] : n;
  const dim = Array.isArray(dims) && dims.length >= 2 ? dims[1] : Math.floor(data.length / Math.max(1, batch));
  const out = [];
  for (let i = 0; i < batch; i++) {
    const start = i * dim;
    out.push(data.slice(start, start + dim));
  }
  return out;
}

async function embedTextsBatched(texts, batchSize = 16) {
  const extractor = await getEmbedder();
  const buffers = [];

  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const out = await extractor(batch, { pooling: "mean", normalize: true });

    const data = out?.data;
    if (!data) throw new Error("Embedding output missing data");

    const rows = splitBatched(out?.dims, data, batch.length);
    for (const row of rows) {
      const f32 = Float32Array.from(row);
      buffers.push(f32.buffer);
    }
  }

  return buffers;
}

async function embedTextsCached(pageUrl, texts, useCache) {
  const results = new Array(texts.length);

  const keys = await Promise.all(
    texts.map(async (t) => `${pageUrl}::${await sha256Hex(t)}`)
  );

  const missingIdx = [];
  const missingTexts = [];

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];

    if (useCache && memCache.has(key)) {
      results[i] = memCache.get(key);
      continue;
    }

    if (useCache) {
      const rec = await idbGet(key).catch(() => null);
      if (rec?.buffer) {
        memCache.set(key, rec.buffer);
        results[i] = rec.buffer;
        continue;
      }
    }

    missingIdx.push(i);
    missingTexts.push(texts[i]);
  }

  if (missingTexts.length) {
    const computed = await embedTextsBatched(missingTexts, 16);

    for (let j = 0; j < computed.length; j++) {
      const i = missingIdx[j];
      const key = keys[i];
      const buf = computed[j];

      results[i] = buf;

      if (useCache) {
        memCache.set(key, buf);
        await idbPut(key, buf).catch(() => null);
      }
    }
  }

  return results;
}

getEmbedder().catch((e) => warn("[offscreen] embedder warm-load failed:", e));

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg?.to !== "offscreen") return;

    if (msg.type === "PING") {
      sendResponse({ ok: true, pong: true });
      return;
    }

    if (msg.type === "OPTIMIZE_QUERY") {
      log("[offscreen] OPTIMIZE_QUERY:", msg.id);
      try {
        const engine = await getLlmEngine();
        const optimized = await optimizeQuery(engine, msg.query);
        log("[offscreen] OPTIMIZE_QUERY done:", msg.id, optimized);
        sendResponse({ ok: true, id: msg.id, optimized });
      } catch (e) {
        console.error("[offscreen] OPTIMIZE_QUERY failed:", e);
        sendResponse({ ok: false, id: msg.id, error: String(e?.message || e) });
      }
      return;
    }

    if (msg.type === "EMBED_TEXTS") {
      log("[offscreen] EMBED_TEXTS:", msg.id, "n=", Array.isArray(msg.texts) ? msg.texts.length : 0);
      try {
        const pageUrl = String(msg.pageUrl || "");
        const texts = Array.isArray(msg.texts) ? msg.texts.map((t) => String(t ?? "")) : [];
        const useCache = !!msg.cache;

        const embeddings = await embedTextsCached(pageUrl, texts, useCache);
        sendResponse({ ok: true, id: msg.id, embeddings });
      } catch (e) {
        console.error("[offscreen] EMBED_TEXTS failed:", e);
        sendResponse({ ok: false, id: msg.id, error: String(e?.message || e) });
      }
      return;
    }

    sendResponse({ ok: false, error: "unknown offscreen msg" });
  })();

  return true;
});
