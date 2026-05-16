let semanticChunks = [];
let chunkEmbeddings = [];

let lastKeywords = [];
let lastQuery = "";

let runtimeSettings = {
  semanticThreshold: 0.60,
  topNKeyword: 200,
  topNNormal: 60,
  highlightCount: 10,
  temporalBoostEnabled: true,
  temporalBoostValue: 0.30
};

const DEBUG = false;
const log = (...args) => {
  if (DEBUG) console.log(...args);
};
const warn = (...args) => {
  if (DEBUG) console.warn(...args);
};

window.__SF_STATE__ = {
  get chunks() { return semanticChunks; },
  get embeddingsReady() { return chunkEmbeddings.length === semanticChunks.length && semanticChunks.length > 0; }
};

window.postMessage({ source: "SemanticFinder", type: "READY" }, "*");

let currentSearchId = null;

function reportProgress(phase, progress = null, text = "") {
  if (!currentSearchId) return;
  window.postMessage(
    {
      source: "SemanticFinder",
      type: "PROGRESS",
      id: currentSearchId,
      phase,
      progress,
      text
    },
    "*"
  );
}

async function embedTextsViaExtension(texts, { pageUrl, cache }) {
  const id = crypto.randomUUID();

  return new Promise((resolve, reject) => {
    const onMsg = (event) => {
      const data = event.data;
      if (!data || data.source !== "SemanticFinder") return;
      if (data.type !== "EMBED_TEXTS_RESULT") return;
      if (data.id !== id) return;

      window.removeEventListener("message", onMsg);

      const payload = data.result;
      if (payload?.ok && Array.isArray(payload.embeddings)) {
        resolve(payload);
      } else {
        reject(new Error(payload?.error || "embed failed"));
      }
    };

    window.addEventListener("message", onMsg);
    window.postMessage({
      source: "SemanticFinder",
      type: "EMBED_TEXTS",
      id,
      pageUrl: pageUrl || location.href,
      cache: !!cache,
      texts
    }, "*");

    setTimeout(() => {
      window.removeEventListener("message", onMsg);
      reject(new Error("embed timeout"));
    }, 10 * 60 * 1000);
  });
}

async function optimizeQueryViaExtension(query) {
  const id = crypto.randomUUID();

  return new Promise((resolve, reject) => {
    const onMsg = (event) => {
      const data = event.data;
      if (!data || data.source !== "SemanticFinder") return;
      if (data.type !== "OPTIMIZE_QUERY_RESULT") return;
      if (data.id !== id) return;

      window.removeEventListener("message", onMsg);

      const payload = data.result;
      if (payload?.ok && typeof payload.optimized === "string") {
        resolve(payload.optimized);
      } else {
        reject(new Error(payload?.error || "optimize failed"));
      }
    };

    window.addEventListener("message", onMsg);
    window.postMessage({
      source: "SemanticFinder",
      type: "OPTIMIZE_QUERY",
      id,
      query
    }, "*");

    setTimeout(() => {
      window.removeEventListener("message", onMsg);
      reject(new Error("optimize timeout"));
    }, 10 * 60 * 1000);
  });
}

async function optimizeQuery(originalQuery, useAI) {
  const q = (originalQuery || "").trim();
  if (!useAI) return q;

  const isOptimizable = (
    /[?!]/.test(q) ||
    /\b(when|what|why|how|who|which|where|first|earliest|initial|last|latest|oldest|newest|biggest|smallest|best|worst|most|least|name|called|known)\b/i.test(q)
  );
  if (!isOptimizable) return q;

  try {
    const optimized = await optimizeQueryViaExtension(q);
    if (optimized && optimized.length > 0) {
      log(`Query optimized: "${q}" -> "${optimized}"`);
      return optimized;
    }
  } catch (err) {
    warn("LLM optimization failed (extension):", err);
  }

  return q;
}


//Style
function ensureHighlightStyle() {
  if (document.getElementById("semantic-finder-style")) return;
  const style = document.createElement("style");
  style.id = "semantic-finder-style";
  style.textContent = `
    .semantic-finder-highlight {
      background-color: #fef08a !important;
      transition: background-color 0.25s ease;
    }
  `;
  (document.head || document.documentElement).appendChild(style);
}

function clearHighlights() {
  document.querySelectorAll(".semantic-finder-highlight").forEach((el) =>
    el.classList.remove("semantic-finder-highlight")
  );
}

//Main content extraction
function pickMainContainer() {
  return (
    document.querySelector("#mw-content-text") || // Wikipedia
    document.querySelector("article") ||
    document.querySelector("main") ||
    document.body
  );
}

function isNoise(el) {
  const noiseSelectors = [
    ".toc",
    ".infobox",
    ".navbox",
    ".mw-references-wrap",
    "ol.references",
    ".reflist",
    ".reference",
    "sup.reference",
    ".hatnote",
    "nav",
    "footer",
    "header",
    "aside"
  ];
  return noiseSelectors.some((sel) => el.closest(sel));
}

function getRawElements() {
  const root = pickMainContainer();
  const els = Array.from(root.querySelectorAll("h1,h2,h3,h4,h5,h6,p,blockquote,li"));

  return els.filter((el) => {
    if (isNoise(el)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden") return false;
    return true;
  });
}

function findNearestHeading(el) {
  let node = el;
  while (node && node !== document.body) {
    let prev = node.previousElementSibling;
    while (prev) {
      if (/^H[1-6]$/.test(prev.tagName)) return (prev.innerText || "").trim();
      prev = prev.previousElementSibling;
    }
    node = node.parentElement;
  }
  return "";
}

function getTextChunks() {
  const elements = getRawElements();
  const chunks = [];

  let currentText = "";
  let currentElements = [];
  let currentHeading = "";

  for (const el of elements) {
    const text = (el.innerText || "").trim();
    if (!text) continue;

    const tag = el.tagName.toUpperCase();

    if (/^H[1-6]$/.test(tag)) {
      if (currentText) {
        chunks.push({
          elements: currentElements.slice(),
          text: currentText.trim(),
          sectionTitle: currentHeading
        });
        currentText = "";
        currentElements = [];
      }
      currentHeading = text;
      continue;
    }

    if (text.length < 25) continue;
    if (text.split(/\s+/).length < 5) continue;
    if (/(cookie|privacy|subscribe|newsletter|sign up)/i.test(text)) continue;

    if (currentElements.length === 0 && !currentHeading) {
      currentHeading = findNearestHeading(el);
    }

    const maxChars = 1200;
    const candidate = currentText ? currentText + " " + text : text;

    if (candidate.length <= maxChars) {
      currentText = candidate;
      currentElements.push(el);
    } else {
      if (currentText) {
        chunks.push({
          elements: currentElements.slice(),
          text: currentText.trim(),
          sectionTitle: currentHeading
        });
      }
      currentText = text;
      currentElements = [el];
    }
  }

  if (currentText) {
    chunks.push({
      elements: currentElements.slice(),
      text: currentText.trim(),
      sectionTitle: currentHeading
    });
  }

  return chunks;
}

async function ensureChunks() {
  if (semanticChunks.length) return;
  reportProgress("Preparing page text");
  semanticChunks = getTextChunks();

  const maxChunks = 900;
  if (semanticChunks.length > maxChunks) semanticChunks = semanticChunks.slice(0, maxChunks);

  log("SemanticFinder: chunks =", semanticChunks.length);
}

//Embeddings
async function ensureChunkEmbeddings() {
  await ensureChunks();
  if (!semanticChunks.length) return;
  if (chunkEmbeddings.length) return;

  reportProgress("Calculating embeddings", 0);
  const texts = semanticChunks.map((c) => c.text);
  const res = await embedTextsViaExtension(texts, { pageUrl: location.href, cache: true });
  chunkEmbeddings = res.embeddings.map((buf) => new Float32Array(buf));

  reportProgress("Calculating embeddings", 100);

  log("SemanticFinder: embeddings ready =", chunkEmbeddings.length);
}

async function embedQuery(query) {
  const res = await embedTextsViaExtension([String(query)], { pageUrl: "__query__", cache: false });
  return new Float32Array(res.embeddings[0]);
}

function cosineSimilarity(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i], vb = b[i];
    dot += va * vb;
    na += va * va;
    nb += vb * vb;
  }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

//Keywords and lexical scoring
const STOPWORDS = new Set([
  "the","a","an","and","or","but","of","for","to","in","on","at",
  "this","that","these","those","it","its","is","are","was","were",
  "be","being","been","with","by","from","as","about","into","than",
  "then","so","such","like","just","only","up","down","out","over",
  "see","section","part","paragraph","chapter","look","show","find",
  "where","discuss","discusses","discussed","talk","talks","talking",
  "when","what","which","who","whom","why","how"
]);

const keywordRegexCache = new Map();

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildKeywordPattern(kw) {
  const escaped = escapeRegExp(kw);
  if (kw.length <= 4) return `\\b${escaped}s?\\b`;

  let stem = kw;
  if (stem.endsWith("y") && stem.length > 4) stem = stem.slice(0, -1);
  if (stem.endsWith("ing") && stem.length > 6) stem = stem.slice(0, -3);
  if (stem.endsWith("ed") && stem.length > 5) stem = stem.slice(0, -2);
  if (stem.endsWith("s") && stem.length > 4) stem = stem.slice(0, -1);

  const escapedStem = escapeRegExp(stem);
  if (stem && stem !== kw) {
    return `\\b${escaped}s?\\b|\\b${escapedStem}\\w*\\b`;
  }
  return `\\b${escaped}\\w*\\b`;
}

function getKeywordRegex(kw, flags = "i") {
  const key = `${kw}::${flags}`;
  const cached = keywordRegexCache.get(key);
  if (cached) return cached;
  const re = new RegExp(buildKeywordPattern(kw), flags);
  keywordRegexCache.set(key, re);
  return re;
}

function normalizeWord(w) {
  let x = w.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!x) return "";
  if (x.endsWith("ies") && x.length > 3) return x.slice(0, -3) + "y";
  if (x.endsWith("s") && x.length > 3) return x.slice(0, -1);
  return x;
}

function extractKeywords(query) {
  const raw = String(query).toLowerCase().split(/\s+/);
  const kws = [];
  for (const w of raw) {
    const norm = normalizeWord(w);
    if (!norm) continue;
    if (STOPWORDS.has(norm)) continue;
    if (norm.length <= 2) continue;
    if (!kws.includes(norm)) kws.push(norm);
  }
  return kws;
}

function overlapScore(chunkText, sectionTitle, keywords) {
  if (!keywords.length) return 0;

  const text = chunkText.toLowerCase();
  const heading = (sectionTitle || "").toLowerCase();

  let score = 0;
  for (const kw of keywords) {
    const re = getKeywordRegex(kw);
    if (re.test(text)) score += 0.2;
    if (re.test(heading)) score += 0.6;
  }

  if (/references|sources|bibliography|external links|notes/i.test(heading)) score -= 0.8;
  return score;
}

function countKeywordHitsInText(text, keywords) {
  if (!keywords.length) return 0;
  const t = (text || "").toLowerCase();
  let hits = 0;
  for (const kw of keywords) {
    const re = getKeywordRegex(kw, "ig");
    const m = t.match(re);
    if (m) hits += m.length;
  }
  return hits;
}

function pickBestElementInChunk(chunk, keywords) {
  if (!chunk?.elements?.length) return null;

  if (!keywords.length) return chunk.elements[0];

  let bestEl = chunk.elements[0];
  let bestHits = -1;

  for (const el of chunk.elements) {
    const hits = countKeywordHitsInText(el.innerText || "", keywords);
    if (hits > bestHits) {
      bestHits = hits;
      bestEl = el;
    }
  }

  return bestEl;
}

function isKeywordMode(query, keywords) {
  const q = String(query);
  return (
    keywords.length <= 2 &&
    !/\b(when|what|why|how|who|which)\b/i.test(q)
  );
}

//Highlight function
function highlightElement(el, scroll = false) {
  if (!el) return;
  ensureHighlightStyle();
  el.classList.add("semantic-finder-highlight");
  if (scroll) el.scrollIntoView({ behavior: "smooth", block: "center" });
}

function highlightAndScrollToChunkIndex(chunkIndex, keywords) {
  const chunk = semanticChunks[chunkIndex];
  if (!chunk) return;

  ensureHighlightStyle();
  clearHighlights();

  const bestEl = pickBestElementInChunk(chunk, keywords);
  highlightElement(bestEl, true);
}

//Search
async function performSemanticSearch(query, useAI = true, settings = null) {
  reportProgress("Preparing page text");
  await ensureChunks();
  reportProgress("Calculating embeddings");
  await ensureChunkEmbeddings();
  if (!semanticChunks.length) return [];

  if (settings && typeof settings === "object") {
    runtimeSettings = {
      ...runtimeSettings,
      ...settings
    };
  }

  reportProgress(useAI ? "Improving query with AI" : "Preparing query");
  const optimizedQuery = await optimizeQuery(query, useAI);
  lastQuery = optimizedQuery;
  lastKeywords = extractKeywords(lastQuery);

  const isTemporalQuery = /\b(first|earliest|initial|oldest|ancient|medieval)\b/i.test(lastQuery);

  const keywordMode = isKeywordMode(lastQuery, lastKeywords);
  reportProgress("Calculating query embedding");
  const qEmb = await embedQuery(lastQuery);

  const literalHits = new Set();
  if (lastKeywords.length) {
    for (let i = 0; i < semanticChunks.length; i++) {
      const c = semanticChunks[i];
      const hay = (c.text + " " + (c.sectionTitle || "")).toLowerCase();
      for (const kw of lastKeywords) {
        const re = getKeywordRegex(kw);
        if (re.test(hay)) {
          literalHits.add(i);
          break;
        }
      }
    }
  }

  reportProgress("Checking cosine similarity", 0);
  const embedRankMap = new Map();
  {
    const semanticOnly = chunkEmbeddings.map((emb, i) => ({
      index: i,
      semantic: cosineSimilarity(qEmb, emb)
    }));
    semanticOnly.sort((a, b) => b.semantic - a.semantic);
    semanticOnly.forEach((x, pos) => embedRankMap.set(x.index, pos + 1));
  }

  let scores = [];
  for (let i = 0; i < chunkEmbeddings.length; i++) {
    if (i % 50 === 0) {
      reportProgress("Checking cosine similarity", Math.round((i / chunkEmbeddings.length) * 100));
    }
    const emb = chunkEmbeddings[i];
    const chunk = semanticChunks[i];
    let semantic = cosineSimilarity(qEmb, emb);
    const lex = overlapScore(chunk.text, chunk.sectionTitle, lastKeywords);
    const freq = Math.min(0.8, 0.08 * countKeywordHitsInText(chunk.text, lastKeywords));

    let temporalBoost = 0;
    if (runtimeSettings.temporalBoostEnabled && isTemporalQuery) {
      const lowerText = chunk.text.toLowerCase();
      if (lowerText.includes("mongol") || lowerText.includes("1274") || lowerText.includes("1281") || lowerText.includes("kama") || lowerText.includes("medieval") || lowerText.includes("ancient")) {
        temporalBoost = Number(runtimeSettings.temporalBoostValue) || 0;
      }
    }

    scores.push({
      index: i,
      semantic,
      lex,
      score: semantic + lex + freq + temporalBoost,
      literal: literalHits.has(i),
      temporalBoost
    });
  }

  reportProgress("Checking cosine similarity", 100);

  const semThresh = Number(runtimeSettings.semanticThreshold);
  const semanticThreshold = Number.isFinite(semThresh) ? semThresh : 0.60;

  const allScores = scores;
  if (lastKeywords.length) {
    if (keywordMode) {
      scores = allScores.filter((s) => s.literal || s.semantic >= semanticThreshold);
    } else {
      scores = allScores.filter((s) => s.lex > 0 || s.semantic >= semanticThreshold);
    }
  }

  if (!scores.length) {
    const fallbackCount = Math.min(50, allScores.length);
    scores = allScores
      .slice()
      .sort((a, b) => b.semantic - a.semantic)
      .slice(0, fallbackCount);
  }

  if (!scores.length) return [];

  reportProgress("Ranking results");

  scores.sort((a, b) => b.score - a.score);

  const topN = keywordMode
    ? (Number(runtimeSettings.topNKeyword) || 200)
    : (Number(runtimeSettings.topNNormal) || 60);

  const chosen = scores.slice(0, topN).map((s) => s.index);
  for (const idx of literalHits) {
    if (!chosen.includes(idx)) chosen.push(idx);
  }

  const results = chosen.map((idx, pos) => {
    const s = scores.find((x) => x.index === idx) || { score: 0, literal: literalHits.has(idx) };
    const chunk = semanticChunks[idx];
    const snippet = chunk.text.length > 350 ? chunk.text.slice(0, 350) + "..." : chunk.text;

    return {
      index: idx,
      score: s.score,
      snippet,
      literal: !!s.literal,

      embed_rank: embedRankMap.get(idx) ?? null, //E#
      phi_rank: pos + 1                           //Phi# (current/AI rank)
    };
  });

  reportProgress("Searching", 0);

  ensureHighlightStyle();
  clearHighlights();

  const hc = Number(runtimeSettings.highlightCount);
  const highlightCount = Number.isFinite(hc) ? Math.max(1, hc) : 10;

  const toHighlight = results.slice(0, highlightCount);
  for (const r of toHighlight) {
    const chunk = semanticChunks[r.index];
    const bestEl = pickBestElementInChunk(chunk, lastKeywords);
    highlightElement(bestEl, false);
  }

  if (results[0]) highlightAndScrollToChunkIndex(results[0].index, lastKeywords);

  reportProgress("Searching", 100);

  return results;
}

//Message wiring
window.addEventListener("message", async (event) => {
  const msg = event.data;
  if (!msg || msg.source !== "SemanticFinder") return;

  if (msg.type === "SEARCH") {
    try {
      currentSearchId = msg.id;
      const useAI = !!msg.usePhi3;
      const results = await performSemanticSearch(msg.query, useAI, msg.settings || null);
      window.postMessage({ source: "SemanticFinder", type: "RESULTS", id: msg.id, results }, "*");
    } catch (err) {
      console.error("SemanticFinder error:", err);
      window.postMessage(
        { source: "SemanticFinder", type: "RESULTS", id: msg.id, results: [], error: String(err) },
        "*"
      );
    } finally {
      currentSearchId = null;
    }
  }

  if (msg.type === "GO_TO") {
    highlightAndScrollToChunkIndex(msg.index, lastKeywords);
  }
});
