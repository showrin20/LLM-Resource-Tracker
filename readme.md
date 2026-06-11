# LLM Resource Tracker

A browser extension that estimates the token, energy, and water usage of your LLM interactions — locally, with no data leaving your device.

## Features

- **Auto-detection** on ChatGPT, Claude, and Gemini — captures prompts and responses without any manual steps
- **Manual entry** for usage the content script can't see: API calls (OpenAI, Anthropic, etc.), local models (Ollama, LM Studio), or batch jobs
- **Popup dashboard** showing lifetime totals, today's usage, and a scrollable history of the last 20 interactions
- **Ambient water stream** — a canvas visualization that depletes as your estimated daily water budget is consumed
- **Per-entry delete** to correct bad auto-captures (e.g. partial responses)
- **Configurable daily water budget** used as a visual reference scale (not a hard limit)
- **100% local** — `chrome.storage.local` only, no network requests, no telemetry

## Supported sites

| Site | Detection method |
|---|---|
| `chat.openai.com` / `chatgpt.com` | Send-button click + `data-testid` selectors |
| `claude.ai` | ProseMirror contenteditable + `aria-label` selectors |
| `gemini.google.com` | Angular custom elements (`rich-textarea`, `message-content`) |

## Estimation model

All numbers are **heuristic estimates**, not measured values. They are useful for tracking relative trends, not billing or precise accounting.

| Metric | Formula | Notes |
|---|---|---|
| Tokens | `(promptChars + responseChars) / 4` | ~4 chars/token for English prose; code and CJK can deviate 2–3× |
| Energy (Wh) | `(tokens / 1000) × model_factor` | Factors: small = 0.2, medium = 1.0, large = 3.0 Wh/1K tokens |
| Water (mL) | `energy_wh × 1.8` | 1.8 mL/Wh for evaporative-cooled data centers (coarse average) |

Custom model factors can be entered manually when logging API or local model usage.

## Installation (unpacked)

1. Clone or download this repository.
2. Open `chrome://extensions` (Chrome/Edge/Brave) or `about:debugging#/runtime/this-firefox` (Firefox).
3. Enable **Developer mode**, then click **Load unpacked**.
4. Select the project folder.
5. The extension icon appears in the toolbar. Click it to open the dashboard.

## Files

```
manifest.json      Extension manifest (MV3)
content.js         Auto-detection content script (runs on supported chat sites)
storage.js         Shared storage + estimation module (loaded in both content and popup)
popup.html         Dashboard HTML
popup.js           Dashboard rendering and controls
manualEntry.js     Manual logging form logic
waterStream.js     Canvas water-stream visualization
styles.css         Popup styles
```

## Updating selectors

LLM chat sites are SPAs that rename their DOM attributes without notice. If auto-detection silently stops working on a site:

1. Open DevTools on the chat page and inspect the composer, send button, or an assistant message bubble.
2. Prefer selectors in this order: `data-testid` → `aria-*` → custom element tag → semantic role → class names (most fragile).
3. Prepend the new selector to the relevant array in `SITE_CONFIGS` inside `content.js`. Keep old selectors as fallbacks.

A broken selector causes silent no-ops — it never disturbs the page. Manual entry always remains available.

## Privacy

- No network requests of any kind (`fetch`, `XHR`, WebSocket).
- No analytics, crash reporting, or telemetry.
- All data is stored in `chrome.storage.local` and never leaves the browser.
- Only the `storage` permission is declared in `manifest.json`.
- Prompt and response text is truncated to 2,000 characters each before being stored (estimation runs on the full text first).
