# SEMANTIC SEARCH

Browser-Embedded Hybrid Retrieval-Augmented Semantic Finder with Client-Side LLM-Driven Query Expansion and Vector-Lexical Reranking (BEHRAS-FINDER w/ CLQEX-VLR)

# WHAT IS SEMANTIC SEARCH?

Semantic Search (Ss) is basically smarter and more versatile F3(ctrl F). 

Search for any words or phrases you remember, no need to state them word by word. 

It is often painfully miserable to find that one section in a dense or long text. F3 only matches searches based on direct match. With Semantic Search you can search for related words to your target, entire phrases to locate the right passage in the text, or even ask questions about the page with the experimental AI augmentation feature.



## Showcase:

### Sample question search with AI assistance (generally tricky with pure embeddings: requires contextual understanding):
<img width="1261" height="980" alt="image" src="https://github.com/user-attachments/assets/f807c146-0b53-4fb7-87ae-1ebcf6df937e" />

### General search query (user doesnt remember the name of the Sierpinski triangle) Pure embeddings search:
<img width="1271" height="625" alt="image" src="https://github.com/user-attachments/assets/4af57b5a-e766-4d8d-bcbd-4c9f5c69d99b" />

### Finds the only mention of topology (tricky, different morphology) Pure embeddings search:
<img width="1308" height="609" alt="image" src="https://github.com/user-attachments/assets/a6b27e30-e37c-40b9-89ab-76335c44d1cd" />

### General search query, pure embeddings:
<img width="1289" height="717" alt="image" src="https://github.com/user-attachments/assets/15f0a6eb-f056-405b-b869-5cc14ffb1e76" />




## NOTE
The model runs locally and is entirely free. Currently the biggest issue is performance and efficiency. It takes time to embed the whole page and this scales linearly with the length of the text.
This is still in development, currently kinda slow ngl, so I need YOUR help to make it usable.
Also currenlty using Xenova/all-mpnet-base-v2, probably swtich to something newer and better, like Gemma300 or smth...
Feel free to help out.

Peace.

## Instructions:

npm install
npm run build

# Semantic Finder (Hybrid) - shared WebLLM (offscreen)

This version loads WebLLM once in an MV3 **offscreen document** and reuses it across all tabs.

## 1) Build local bundles (required)
Chrome extensions cannot import JS from CDNs. You must bundle `@mlc-ai/web-llm` locally.

From this folder:

```bash
npm install
npm run build
```

This generates:

- `vendor/web-llm.bundle.js`
- `vendor/transformers.bundle.js`

These bundles are not committed. The extension will still load without them, but AI + embeddings will error with a clear message until you build.

## 2) Load the extension
Open `chrome://extensions` -> enable Developer Mode -> **Load unpacked** -> select this folder.

## Debugging
- Service worker logs: `chrome://extensions` -> your extension -> **Service worker** -> Inspect
- Offscreen logs: from the service worker console run:

```js
chrome.runtime.sendMessage({ to: "offscreen", type: "PING" }).then(console.log)
```

To trigger a manual optimization test:

```js
chrome.runtime.sendMessage({ to: "offscreen", type: "OPTIMIZE_QUERY", id: "t1", query: "first invasion of Japan" }).then(console.log)

```

To trigger a manual embedding test:

```js
chrome.runtime.sendMessage({ type: "EMBED_TEXTS", id: "e1", pageUrl: "test", cache: false, texts: ["hello", "world"] }).then(console.log)
```
